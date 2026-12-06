import {
  improve,
  remember,
  requestForget,
  supersede
} from "./lifecycle.mjs";

export async function toolRemember(args = {}) {
  return remember(args);
}

export async function toolImprove(args = {}) {
  return improve(args);
}

export async function toolSupersede(args = {}) {
  return supersede(args);
}

export async function toolRequestForget(args = {}) {
  return requestForget(args);
}
