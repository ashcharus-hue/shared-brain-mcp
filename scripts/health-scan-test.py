from pathlib import Path
import datetime, json, os, subprocess, sys, tempfile

scanner = Path(__file__).with_name('weekly_health_live_audit.py')
with tempfile.TemporaryDirectory(prefix='brain-health-fixture-') as temp:
    root = Path(temp)
    obs, wiki = root / 'obs', root / 'wiki'
    obs.mkdir(); wiki.mkdir()
    (obs / 'index.md').write_text('# Index\n[[missing-note]]\n', encoding='utf-8')
    # Secret scan (2026-12-03): real-looking values are flagged; digits inside
    # long codes and [REDACTED] placeholders are not.
    (obs / 'secrets.md').write_text('\n'.join([
        'Call +91 98765 43210 about the order.',
        'Seal: hmac-sha256:8d2dc2f529c3040bb19c5824387e3aa2668e0d0ef889c7f5ad8636f016709c2c',
        'Entity project:study-os:de4cb892 and run 9062ce7b-c3be-4bb8-b188-02222d811eb9',
        'A field like `password=[REDACTED_SECRET]` becomes `password=[REDACTED_SECRET]` after the fix.',
        'api_key=sk_live_abc123def456ghi789',
        'Retrieval improves markedly (arxiv 2501.13956, 2601.07468).',
    ]) + '\n', encoding='utf-8')
    (wiki / 'index.md').write_text('# Wiki\n[CLI `name`](procedures/cli.md)\n', encoding='utf-8')
    (wiki / 'procedures').mkdir()
    (wiki / 'procedures/cli.md').write_text('# CLI\n', encoding='utf-8')
    cfg = root / 'config.json'
    cfg.write_text(json.dumps({'paths': {'root': str(root), 'obsidian': str(obs), 'llmWiki': str(wiki), 'knowledgeGraph': str(root / 'missing.sqlite')}}), encoding='utf-8')
    env = dict(os.environ, SHARED_BRAIN_CONFIG=str(cfg))
    def run():
        return subprocess.run([sys.executable, str(scanner)], env=env, capture_output=True, text=True)
    first = run()
    assert first.returncode == 0, first.stderr
    result = json.loads(first.stdout)
    report = json.loads(Path(result['report_path']).read_text(encoding='utf-8'))
    assert report['obsidian']['broken_count'] == 1
    flagged = sorted((c['type'], c['line']) for c in report['obsidian']['secret_candidates'] if c['file'].endswith('secrets.md'))
    assert flagged == [('api-key-assignment', 5), ('phone-like', 1)], flagged
    assert report['llm_wiki']['missing_index_count'] == 0, 'Markdown catalogue link not counted'
    assert datetime.datetime.fromisoformat(report['generated_at']).date() == datetime.datetime.now().astimezone().date()
    assert not (root / 'missing.sqlite').exists(), 'Scan created missing database'
    second = run()
    assert second.returncode == 0, second.stderr
    assert json.loads(second.stdout)['report_path'] != result['report_path'], 'Report overwritten'
    (obs / 'index.md').unlink(); (obs / 'secrets.md').unlink(); obs.rmdir()
    failed = run()
    assert failed.returncode != 0, 'Missing root incorrectly passed'
    assert len(list((root / 'health-checks').glob('*.json'))) == 2
print('PASS: real phone numbers and keys flagged, codes and [REDACTED] placeholders ignored; current timestamp; configured roots; broken-link detection; read-only KG; unique reports; fail-closed missing root.')
