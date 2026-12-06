// The stage's control panel: an ordinary page, at home in an OBS dock. It
// holds no state of its own; it shows what the stage reports and sends
// changes to it.
import { Remote, type RemoteTransport } from '@vrmjs/vrm';
import { DEFAULT_STATE, remoteOptions, type FileMessage, type Framing, type StageState, type StageStatus } from './protocol.ts';

const $ = <T extends HTMLElement>(id: string): T => document.querySelector<T>(`#${id}`)!;
const params = new URLSearchParams(location.search);
const connection = $('connection');
const message = $('message');
const expressions = $('expressions');
const pairButton = $<HTMLButtonElement>('pair');

let remote: Remote;
let status: StageStatus | null = null;
let state: StageState = structuredClone(DEFAULT_STATE);
let lastHeard = 0;
/** The ways the stage has been heard: files only travel by 'broadcast'. */
const heardVia = new Set<RemoteTransport>();
/** A slider being dragged is not moved by the stage's reports. */
let dragging: Element | null = null;

function set(patch: Partial<StageState>): void {
  Object.assign(state, patch);
  remote.send('set', patch);
  render();
}

function sendFile(slot: FileMessage['slot'], file: File | undefined): void {
  if (!file) return;
  message.textContent = '';
  if (status && !heardVia.has('broadcast')) {
    message.textContent = 'This panel reaches the stage only through OBS, which cannot carry files. Give an address (URL) instead, or open this panel as a dock inside OBS.';
    return;
  }
  remote.send('file', { slot, name: file.name, blob: file } satisfies FileMessage);
}

const SHOTS: Record<string, string> = { full: 'Full body', bust: 'Bust', face: 'Face', custom: 'Custom' };
const framingLabel = (framing: Framing): string => (framing.startsWith('preset:') ? framing.slice(7) : (SHOTS[framing] ?? framing));

/** Rebuilds what depends on the stage's report. */
function render(): void {
  const alive = status !== null && performance.now() - lastHeard < 4000;
  connection.classList.toggle('ok', alive);
  if (!alive || !status) {
    connection.textContent = status ? 'The stage stopped answering (hidden in OBS, or closed).' : 'Looking for the stage…';
  } else {
    const lines = [`Stage connected · ${status.backend === 'webgpu' ? 'WebGPU' : 'WebGL2'} · ${status.fps} fps`];
    if (status.obs.available) {
      const air = [status.obs.streaming ? 'streaming' : '', status.obs.recording ? 'recording' : ''].filter(Boolean).join(', ');
      lines.push(`OBS scene: ${status.obs.scene ?? '?'}${status.obs.visible ? '' : ' (stage hidden)'}${air ? ` · ${air}` : ''}`);
    }
    if (status.busy) lines.push(status.busy);
    connection.textContent = lines.join('\n');
  }
  if (status?.error) message.textContent = status.error;

  $('modelName').textContent = status?.model ? `${status.model.name}${status.model.warnings ? ` (${status.model.warnings} load warnings)` : ''}` : state.model ? state.modelName : 'none';
  $('sceneName').textContent = state.scene ? state.sceneName || state.scene : 'no scene';
  $('animationName').textContent = state.animation ? state.animationName || state.animation : 'no animation';

  // Shots: the three computed ones, then the scene file's cameras.
  const framing = $('framing');
  for (const old of framing.querySelectorAll('[data-preset]')) old.remove();
  for (const name of status?.cameras ?? []) {
    const button = document.createElement('button');
    button.dataset.framing = `preset:${name}`;
    button.dataset.preset = '';
    button.textContent = name;
    framing.append(button);
  }
  for (const button of framing.querySelectorAll<HTMLButtonElement>('button')) button.classList.toggle('on', button.dataset.framing === state.framing);

  for (const input of document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-state]')) {
    if (input === dragging) continue;
    const value = state[input.dataset.state as keyof StageState];
    if (input instanceof HTMLInputElement && input.type === 'checkbox') input.checked = value === true;
    else input.value = String(value);
  }
  $('colorRow').hidden = state.backdrop !== 'color';
  if (dragging !== $('color')) {
    $<HTMLInputElement>('color').value = `#${state.color.map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join('')}`;
  }

  // Expression sliders, rebuilt only when the avatar's list changes.
  const names = status?.model?.expressions ?? [];
  if (expressions.dataset.names !== names.join('\n')) {
    expressions.dataset.names = names.join('\n');
    expressions.textContent = names.length ? '' : 'none';
    expressions.classList.toggle('hint', names.length === 0);
    for (const name of names) {
      const row = document.createElement('label');
      row.className = 'slider';
      const text = document.createElement('span');
      text.textContent = text.title = name;
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '0';
      slider.max = '1';
      slider.step = '0.01';
      slider.dataset.expression = name;
      slider.addEventListener('input', () => set({ expressions: { ...state.expressions, [name]: Number(slider.value) } }));
      row.append(text, slider);
      expressions.append(row);
    }
  }
  for (const slider of expressions.querySelectorAll<HTMLInputElement>('input')) {
    if (slider !== dragging) slider.value = String(state.expressions[slider.dataset.expression!] ?? 0);
  }

  // OBS scenes paired with shots.
  const obsScene = status?.obs.scene ?? null;
  pairButton.hidden = obsScene === null;
  if (obsScene !== null) pairButton.textContent = `Use “${framingLabel(state.framing)}” whenever OBS shows “${obsScene}”`;
  $('obsHint').hidden = status?.obs.available === true;
  const pairs = $('pairs');
  pairs.textContent = '';
  for (const [name, shot] of Object.entries(state.obsScenes)) {
    const row = document.createElement('div');
    const text = document.createElement('span');
    text.textContent = `${name} → ${framingLabel(shot)}`;
    const remove = document.createElement('button');
    remove.textContent = '×';
    remove.title = 'Remove';
    remove.addEventListener('click', () => {
      const rest = { ...state.obsScenes };
      delete rest[name];
      set({ obsScenes: rest });
    });
    row.append(text, remove);
    pairs.append(row);
  }
}

async function main(): Promise<void> {
  remote = await Remote.open(remoteOptions(params));
  remote.on('status', (report: StageStatus, _from, via) => {
    heardVia.add(via);
    lastHeard = performance.now();
    status = report;
    state = report.state;
    render();
  });
  remote.send('hello');
  // Keep asking until a stage answers (it may start after the panel), and notice when it goes quiet.
  setInterval(() => {
    if (performance.now() - lastHeard > 2000) remote.send('hello');
    render();
  }, 1000);

  // The addresses to paste into OBS: this page's, with the same line settings.
  const query = ['channel', 'ws', 'password'].filter((key) => params.has(key)).map((key) => `${key}=${encodeURIComponent(params.get(key)!)}`).join('&');
  const here = new URL('.', location.href).href;
  $('stageUrl').textContent = `${here}${query ? `?${query}` : ''}`;
  $('controlUrl').textContent = `${here}control.html${query ? `?${query}` : ''}`;

  document.addEventListener('pointerdown', (e) => {
    dragging = e.target instanceof HTMLInputElement ? e.target : null;
  });
  document.addEventListener('pointerup', () => {
    dragging = null;
  });

  for (const input of document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-state]')) {
    input.addEventListener('input', () => {
      const key = input.dataset.state as keyof StageState;
      const value = input instanceof HTMLInputElement && input.type === 'checkbox' ? input.checked : input.type === 'range' ? Number(input.value) : input.value;
      set({ [key]: value } as Partial<StageState>);
    });
  }
  $<HTMLInputElement>('color').addEventListener('input', (e) => {
    const hex = (e.target as HTMLInputElement).value;
    set({ color: [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number] });
  });
  $('framing').addEventListener('click', (e) => {
    const framing = (e.target as HTMLElement).dataset?.framing as Framing | undefined;
    if (framing) set({ framing });
  });
  pairButton.addEventListener('click', () => {
    if (status?.obs.scene) set({ obsScenes: { ...state.obsScenes, [status.obs.scene]: state.framing } });
  });

  const fileName = (url: string): string => decodeURIComponent(url.split(/[?#]/)[0]!.split('/').pop() ?? url);
  const byUrl = (slot: 'model' | 'scene', input: HTMLInputElement) => () => {
    const url = input.value.trim();
    if (!url) return;
    message.textContent = '';
    set({ [slot]: url, [`${slot}Name`]: fileName(url) } as Partial<StageState>);
    input.value = '';
  };
  $('modelLoad').addEventListener('click', byUrl('model', $('modelUrl')));
  $('sceneLoad').addEventListener('click', byUrl('scene', $('sceneUrl')));
  const picker = (slot: FileMessage['slot'], button: string, input: string): void => {
    const pick = $<HTMLInputElement>(input);
    $(button).addEventListener('click', () => pick.click());
    pick.addEventListener('change', () => {
      sendFile(slot, pick.files?.[0]);
      pick.value = '';
    });
  };
  picker('model', 'modelFile', 'pickModel');
  picker('scene', 'sceneFile', 'pickScene');
  picker('animation', 'animationFile', 'pickAnimation');
  $('modelClear').addEventListener('click', () => set({ model: null, modelName: '', expressions: {} }));
  $('sceneClear').addEventListener('click', () => set({ scene: null, sceneName: '' }));
  $('animationClear').addEventListener('click', () => set({ animation: null, animationName: '' }));

  // Files dropped anywhere on the panel go by their kind.
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => {
    e.preventDefault();
    for (const file of e.dataTransfer?.files ?? []) {
      const name = file.name.toLowerCase();
      sendFile(name.endsWith('.vrma') ? 'animation' : name.endsWith('.vrm') || name.endsWith('.glb') ? 'model' : 'scene', file);
    }
  });
  render();
}

main().catch((problem) => {
  message.textContent = problem instanceof Error ? problem.message : String(problem);
  console.error(problem);
});
