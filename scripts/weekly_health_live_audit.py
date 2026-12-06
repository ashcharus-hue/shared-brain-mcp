from pathlib import Path
import re, json, datetime, sqlite3, os

config_path = Path(os.environ.get('SHARED_BRAIN_CONFIG', str(Path(__file__).resolve().parents[1] / 'config.json')))
config = json.loads(config_path.read_text(encoding='utf-8-sig'))
generated_at = datetime.datetime.now(datetime.timezone.utc).astimezone()
TODAY = generated_at.date().isoformat()
obs = Path(config['paths']['obsidian'])
wiki = Path(config['paths']['llmWiki'])
if not obs.is_dir() or not wiki.is_dir():
    raise RuntimeError('Health scan requires existing Obsidian and LLM Wiki roots')
outdir = Path(config['paths']['root']) / 'health-checks'
outdir.mkdir(parents=True, exist_ok=True)
report_path = outdir / ('weekly-shared-brain-health-check-' + generated_at.strftime('%Y-%m-%dT%H%M%S%f') + '-live-audit.json')
placeholder={'wikilinks','page-a','page-b','note name','...'}
core={'SCHEMA.md','index.md','log.md','README.md'}
content_dirs={'entities','concepts','comparisons','queries','decisions','procedures','01-Projects','02-Areas','03-Resources','04-Archive','00-Inbox'}
link_re=re.compile(r'\[\[([^\]]+)\]\]')
fenced=re.compile(r'```.*?```',re.S)
inline=re.compile(r'`[^`]*`')
secret_patterns=[
    ('private-key', re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----')),
    ('bearer-token', re.compile(r'Bearer\s+[A-Za-z0-9._~+/=-]{16,}',re.I)),
    ('api-key-assignment', re.compile(r'(?i)\b(api[_-]?key|secret|token|password|passwd|client_secret|refresh_token|access_token)\b\s*[:=]\s*["\']?[^\s"\']{8,}')),
    ('generic-token', re.compile(r'\b(sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{20,})\b')),
    ('email', re.compile(r'\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b')),
    # Not inside a longer code: digits glued to letters are part of a hash,
    # seal or id (e.g. hmac-sha256:9c... in queue cards), not a phone number.
    ('phone-like', re.compile(r'(?<![A-Za-z0-9])(?:\+?\d[\d\s().-]{8,}\d)(?![A-Za-z0-9])')),
    ('sheet-id-like', re.compile(r'\b(?:spreadsheet|sheet)[\w\s_-]*[:=]\s*[A-Za-z0-9_-]{20,}',re.I)),
]
false_file_parts={'.obsidian'}
# A value that is a placeholder, not a secret: [REDACTED...], <your-key>, ***, ${VAR}.
placeholder_value=re.compile(r'[:=]\s*["\']?(?:\[REDACTED|<|\*{3}|\$\{|\{\{)', re.I)
assignment_re=secret_patterns[2][1]

def real_phones(line):
    # arXiv ids (2501.13956) have the shape of a number but are paper references.
    return [m for m in secret_patterns[5][1].finditer(line) if not re.fullmatch(r'\d{4}\.\d{4,5}', m.group(0).strip())]

def real_assignments(line):
    # Each key=value on the line counts unless its value is a placeholder.
    return [m for m in assignment_re.finditer(line) if not placeholder_value.match(line, m.end(1) + len(re.match(r'\s*', line[m.end(1):]).group(0)))]

def read(p):
    return p.read_text(encoding='utf-8',errors='replace')

def md_files(root):
    res=[]
    for p in root.rglob('*.md'):
        rel=p.relative_to(root).as_posix()
        if any(part in rel.split('/') for part in false_file_parts):
            continue
        res.append(p)
    return sorted(res)

def strip_code(s): return inline.sub('', fenced.sub('',s))

def links(s):
    vals=[]
    for m in link_re.finditer(strip_code(s)):
        t=m.group(1).split('|',1)[0].split('#',1)[0].strip().replace('\\','/')
        if t and t.lower() not in placeholder:
            vals.append(t[:-3] if t.lower().endswith('.md') else t)
    return vals

def fm(s):
    if not s.startswith('---'):
        return None, s
    lines=s.splitlines()
    for i in range(1,len(lines)):
        if lines[i].strip()=='---':
            raw='\n'.join(lines[1:i]); body='\n'.join(lines[i+1:])
            data={}; current=None
            for line in raw.splitlines():
                if ':' in line and not line.startswith((' ','\t','-')):
                    k,v=line.split(':',1); current=k.strip(); data[current]=v.strip()
                elif current and line.strip().startswith('-'):
                    data[current]=(data.get(current,'')+' '+line.strip()).strip()
            return data, body
    return None, s

def tags_from(v):
    if not v: return []
    v=v.strip()
    if v.startswith('[') and ']' in v:
        inner=v[v.find('[')+1:v.find(']')]
        return [x.strip().strip('"\'') for x in inner.split(',') if x.strip()]
    return [x.strip().lstrip('-').strip().strip('"\'') for x in v.split() if x.strip() and x.strip()!='[]']

def is_raw(root,p):
    return bool(p.relative_to(root).parts) and p.relative_to(root).parts[0]=='raw'

def is_core(root,p):
    rel=p.relative_to(root)
    return (len(rel.parts)==1 and rel.name in core) or rel.name=='README.md'

def is_content(root,p):
    rel=p.relative_to(root)
    if is_raw(root,p) or is_core(root,p): return False
    return (bool(rel.parts) and rel.parts[0] in content_dirs) or len(rel.parts)==1

def resolve(root, files, t):
    norm=t.strip().replace('\\','/')
    relmap={}; stemmap={}
    for p in files:
        rel=p.relative_to(root).as_posix()
        relmap[rel[:-3].lower()]=p; relmap[rel.lower()]=p
        stemmap.setdefault(p.stem.lower(),[]).append(p)
    low=norm.lower()
    if low in relmap: return True
    return Path(norm).name.lower() in stemmap

def index_link_set(root):
    p=root/'index.md'
    if not p.exists(): return set()
    text = read(p)
    values = links(text)
    # Auto catalogue entries use standard Markdown links, including code in labels.
    from urllib.parse import unquote
    for target in re.findall(r'\[[^\]]+\]\(([^)]+)\)', text):
        target = unquote(target.split('#', 1)[0].strip().strip('<>'))
        if '://' not in target and target.lower().endswith('.md'):
            values.append(target[:-3].removeprefix('./'))
    return set(l.lower().replace('\\','/') for l in values)

def allowed_tags(wiki_root):
    text=read(wiki_root/'SCHEMA.md') if (wiki_root/'SCHEMA.md').exists() else ''
    in_tax=False; allowed=set()
    for line in text.splitlines():
        if line.strip()=='## Tag Taxonomy': in_tax=True; continue
        if in_tax and line.startswith('## '): break
        if in_tax:
            m=re.match(r'\s*-\s*`?([A-Za-z0-9_/-]+)`?\s*$',line)
            if m: allowed.add(m.group(1))
    return allowed

def scan(root, strict_wiki=False):
    files=md_files(root); idx=index_link_set(root); log=read(root/'log.md') if (root/'log.md').exists() else ''
    broken=[]; missing_index=[]; missing_fm=[]; missing_prov=[]; invalid_tags=[]; large=[]; stale=[]; secrets=[]; log_miss=[]
    allowed=allowed_tags(root) if strict_wiki else set()
    for p in files:
        rel=p.relative_to(root).as_posix(); text=read(p); data,body=fm(text)
        if is_content(root,p):
            key=rel[:-3].lower(); stem=p.stem.lower()
            if key not in idx and stem not in idx:
                missing_index.append(rel)
            if data is None:
                missing_fm.append(rel)
            else:
                req=['title','created','updated','type','tags','sources','confidence'] if strict_wiki else ['title','updated','type','tags','sources','confidence']
                miss=[k for k in req if k not in data or data.get(k,'').strip() in ('','[]')]
                if miss: missing_fm.append(rel+' missing '+','.join(miss))
                src=data.get('sources','')
                if src.strip() in ('','[]'):
                    missing_prov.append(rel)
                if strict_wiki:
                    bad=[t for t in tags_from(data.get('tags','')) if t and t not in allowed]
                    if bad: invalid_tags.append({'file':rel,'tags':bad})
                upd=data.get('updated','')[:10]
                try:
                    if upd and (datetime.date.fromisoformat(TODAY)-datetime.date.fromisoformat(upd)).days>90:
                        stale.append({'file':rel,'updated':upd})
                except Exception: pass
            if strict_wiki:
                needle_opts=[rel, rel[:-3], p.stem]
                if not any(n in log for n in needle_opts):
                    log_miss.append(rel)
        for t in links(text):
            if not resolve(root,files,t): broken.append({'file':rel,'target':t})
        nlines=len(text.splitlines())
        if nlines>200:
            large.append({'file':rel,'lines':nlines})
        for i,line in enumerate(text.splitlines(),1):
            for typ,pat in secret_patterns:
                if pat.search(line):
                    if typ=='phone-like' and (re.search(r'\d{4}-\d{2}-\d{2}',line) or 'T' in line or 'C:/' in line or 'http' in line or not real_phones(line)):
                        continue
                    if typ=='api-key-assignment' and ('VOICE_TOOLS_OPENAI_KEY' in line or 'OPENAI_API_KEY' in line or '<' in line or 'example' in line.lower() or not real_assignments(line)):
                        continue
                    secrets.append({'type':typ,'file':rel,'line':i})
    return {'markdown_files':len(files),'content_pages':sum(1 for p in files if is_content(root,p)), 'broken_wikilinks':broken[:50], 'broken_count':len(broken), 'missing_index':missing_index[:100], 'missing_index_count':len(missing_index), 'missing_frontmatter_or_fields':missing_fm[:100], 'missing_frontmatter_count':len(missing_fm), 'missing_provenance':missing_prov[:100], 'missing_provenance_count':len(missing_prov), 'invalid_tags':invalid_tags[:100], 'invalid_tags_count':len(invalid_tags), 'large_pages':large, 'stale_pages':stale, 'log_coverage_missing':log_miss[:100], 'log_coverage_missing_count':len(log_miss), 'secret_candidates':secrets[:50], 'secret_candidate_count':len(secrets)}

def kg_scan():
    kg_path=Path(config['paths']['knowledgeGraph'])
    kg={'exists':kg_path.exists(),'exact_duplicate_current':[], 'multi_current_high_risk':[], 'alias_like_subjects':[]}
    try:
        conn=sqlite3.connect(kg_path.resolve().as_uri() + '?mode=ro', uri=True); conn.row_factory=sqlite3.Row; cur=conn.cursor()
        tables=[r[0] for r in cur.execute("select name from sqlite_master where type='table'")]
        table=None; cols=[]
        for tb in tables:
            cs=[r[1] for r in cur.execute(f'pragma table_info({tb})')]
            if {'subject','predicate','object'}.issubset(cs):
                table=tb; cols=cs; break
        if not table:
            kg['error']='no subject/predicate/object table found'; return kg
        where='where valid_to is null' if 'valid_to' in cols else ''
        extra=', valid_from, valid_to' if 'valid_to' in cols and 'valid_from' in cols else ''
        rows=[dict(r) for r in cur.execute(f'select subject,predicate,object{extra} from {table} {where}')]
        from collections import defaultdict
        groups=defaultdict(list)
        for r in rows: groups[(r['subject'],r['predicate'],r['object'])].append(r)
        kg['exact_duplicate_current']=[{'subject':s,'predicate':p,'object':o,'count':len(v)} for (s,p,o),v in groups.items() if len(v)>1][:50]
        bysp=defaultdict(set)
        for r in rows: bysp[(r['subject'],r['predicate'])].add(r['object'])
        high={'current_status','scheduled_as','next_run_at','latest_ledger_generated_at','latest_successful_run_at','has_cron_job_id','stored_in_llm_wiki','stored_in_obsidian','located_at','has_project_root'}
        kg['multi_current_high_risk']=[{'subject':s,'predicate':p,'objects':sorted(list(objects))[:20],'count':len(objects)} for (s,p),objects in bysp.items() if p in high and len(objects)>1][:50]
        norm={}
        for r in rows:
            n=re.sub(r'[^a-z0-9]+','_',r['subject'].lower()).strip('_')
            norm.setdefault(n,set()).add(r['subject'])
        kg['alias_like_subjects']=[{'normalized':n,'subjects':sorted(ss)} for n,ss in norm.items() if len(ss)>1 and any(k in n for k in ['shared_brain','codex','memory','wiki'])][:50]
    except Exception as e:
        kg['error']=repr(e)
    return kg

result={'generated_at':generated_at.isoformat(),'obsidian':scan(obs,False),'llm_wiki':scan(wiki,True),'kg_scan':kg_scan()}
report_path.write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding='utf-8')
print(json.dumps({'report_path':str(report_path),'summary':{
 'obsidian':{k:result['obsidian'][k] for k in ['markdown_files','content_pages','broken_count','missing_index_count','missing_frontmatter_count','missing_provenance_count','secret_candidate_count']},
 'llm_wiki':{k:result['llm_wiki'][k] for k in ['markdown_files','content_pages','broken_count','missing_index_count','missing_frontmatter_count','missing_provenance_count','invalid_tags_count','secret_candidate_count','log_coverage_missing_count']},
 'kg':{k:len(result['kg_scan'].get(k,[])) if isinstance(result['kg_scan'].get(k),list) else result['kg_scan'].get(k) for k in ['exact_duplicate_current','multi_current_high_risk','alias_like_subjects']}
}},indent=2))
