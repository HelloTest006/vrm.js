import type { AmbientLight, Camera, Engine, Environment, Fog, HemisphereLight, Light, Shadow, ToneMapping } from './engine.ts';
import { Scenery, type SceneryLoadOptions, type SceneryPlacement } from './scenery.ts';
import type { VRMSource } from './vrm.ts';
import { readSource } from './view.ts';
import { isZip, readZip, writeZip, type ZipEntry } from './zip.ts';

/** One piece of scenery in a scene file. */
export interface SceneryDescription extends SceneryPlacement {
  /** The model file; relative URLs are resolved against the scene file's (or name a file inside a saved scene). */
  url: string;
  name?: string;
  castShadow?: boolean;
  receiveShadow?: boolean;
  visible?: boolean;
  /** Whether the lights in the model file shine. Default true. */
  lights?: boolean;
  lightIntensity?: number;
  /** Baked lighting: an image per material name (URLs like `url`). See `SceneryLoadOptions.lightmaps`. */
  lightmaps?: Record<string, string>;
  lightmapIntensity?: number;
}

/**
 * A scene as data: everything around the avatars. Plain JSON, so it can be
 * written by hand, saved to a file, or kept in local storage. Everything is
 * optional; what a scene leaves out, loading it leaves alone.
 */
export interface SceneDescription {
  version?: 1;
  /** Clear colour, sRGB RGBA in 0-1. */
  background?: [number, number, number, number];
  scenery?: SceneryDescription[];
  /** The camera to start with. */
  camera?: Partial<Camera>;
  /** Named camera positions: see `Scene.useCamera`. */
  cameras?: Record<string, Partial<Camera>>;
  light?: Light;
  lights?: Light[];
  ambient?: AmbientLight;
  hemisphere?: HemisphereLight;
  /** `map` is a panorama image's URL (see `Engine.setEnvironmentMap`). */
  environment?: Environment & { map?: string | null };
  exposure?: number;
  toneMapping?: ToneMapping;
  fog?: Fog | null;
  shadow?: Shadow;
}

export interface SceneSaveOptions {
  /**
   * What goes into the file besides the description. 'local' (the default):
   * the models and images that were loaded from files or data, which a
   * description alone could not refer to; what came from a URL stays a URL.
   * 'all': those from URLs too (`.glb` and `.vrm` models and the environment
   * map), so the file works on its own.
   */
  embed?: 'local' | 'all';
}

export interface SceneLoadOptions {
  engine: Engine;
  signal?: AbortSignal;
  /** What relative URLs in the description are resolved against. Default: the scene file's URL, or the page's. */
  baseUrl?: string | URL;
}

/**
 * The set an avatar stands in: scenery, lights, environment and cameras,
 * loaded from (and saved back to) a `SceneDescription`.
 *
 *   const scene = await Scene.load('/scenes/studio.json', { engine });
 *   scene.useCamera('closeup', 0.8);
 *   localStorage.setItem('scene', JSON.stringify(scene));   // toJSON(): what came from URLs
 *   const file = await scene.save();                        // everything, as one file
 *
 * Avatars are not part of a scene: load them with `VRM.load` as usual.
 */
export class Scene {
  readonly engine: Engine;
  /** Named camera positions. Add to it freely. */
  cameras: Record<string, Partial<Camera>> = {};
  readonly #scenery: Scenery[] = [];
  #environmentMap: string | Blob | null = null;
  #disposed = false;

  /** An empty scene to build up in code. */
  constructor(engine: Engine) {
    this.engine = engine;
  }

  /**
   * Loads a scene: from a description, from a saved scene file (see `save`)
   * or a JSON file holding a description, given as a URL, a `File` / `Blob`
   * or bytes.
   */
  static async load(source: SceneDescription | string | URL | Blob | ArrayBuffer | Uint8Array, options: SceneLoadOptions): Promise<Scene> {
    const { engine, signal } = options;
    let description: SceneDescription;
    let base = new URL(options.baseUrl ?? globalThis.location?.href ?? 'http://localhost/', globalThis.location?.href);
    // The files inside a saved scene, by path.
    let bundle = new Map<string, Uint8Array>();
    const isData = source instanceof Blob || source instanceof ArrayBuffer || source instanceof Uint8Array;
    if (typeof source === 'string' || source instanceof URL || isData) {
      const url = isData ? null : new URL(source as string | URL, base);
      if (url && !options.baseUrl) base = url;
      const bytes = await readSource(url ?? (source as Blob | ArrayBuffer | Uint8Array), signal);
      let text = bytes;
      if (isZip(bytes)) {
        bundle = await readZip(bytes);
        const inside = bundle.get('scene.json');
        if (!inside) throw new Error('VRM.js: not a scene file (it has no scene.json)');
        text = inside;
      }
      try {
        description = JSON.parse(new TextDecoder().decode(text)) as SceneDescription;
      } catch {
        throw new Error('VRM.js: the scene is neither a saved scene file nor JSON');
      }
    } else {
      description = source;
    }
    if (description.version !== undefined && description.version !== 1) {
      throw new Error(`VRM.js: unsupported scene version ${JSON.stringify(description.version)}`);
    }

    const scene = new Scene(engine);
    const d = description;
    if (d.background) engine.background = [...d.background];
    if (d.light) engine.light = structuredClone(d.light);
    if (d.lights) engine.lights = structuredClone(d.lights);
    if (d.ambient) engine.ambient = structuredClone(d.ambient);
    if (d.hemisphere) engine.hemisphere = structuredClone(d.hemisphere);
    if (d.exposure !== undefined) engine.exposure = d.exposure;
    if (d.toneMapping !== undefined) engine.toneMapping = d.toneMapping;
    if (d.fog !== undefined) engine.fog = structuredClone(d.fog);
    if (d.shadow) engine.shadow = structuredClone(d.shadow);
    if (d.camera) Object.assign(engine.camera, structuredClone(d.camera));
    scene.cameras = structuredClone(d.cameras ?? {});

    try {
      if (d.environment) {
        const { map, ...environment } = d.environment;
        engine.environment = structuredClone(environment);
        if (map !== undefined) {
          const inside = map === null ? undefined : bundle.get(map);
          await scene.setEnvironmentMap(map === null ? null : inside ? new Blob([inside as Uint8Array<ArrayBuffer>]) : String(new URL(map, base)));
        }
      }
      // Everything downloads and decodes side by side.
      await Promise.all(
        (d.scenery ?? []).map(async (item, index) => {
          const { url, visible, lightmaps: lightmapUrls, ...rest } = item;
          const lightmaps: Record<string, VRMSource> = {};
          for (const [material, image] of Object.entries(lightmapUrls ?? {})) {
            lightmaps[material] = bundle.get(image) ?? String(new URL(image, base));
          }
          // In a saved scene a model sits in a folder of its own, with its other files (a .gltf's) beside it.
          const inside = bundle.get(url);
          const folder = url.slice(0, url.lastIndexOf('/') + 1);
          const files: Record<string, Uint8Array> = {};
          for (const [path, data] of inside ? bundle : []) {
            if (path !== url && path.startsWith(folder)) files[path.slice(folder.length)] = data;
          }
          const fileName = url.slice(folder.length);
          const scenery = inside
            ? await Scenery.load(new File([inside as Uint8Array<ArrayBuffer>], fileName), { ...rest, lightmaps, files, engine, signal })
            : await Scenery.load(String(new URL(url, base)), { ...rest, lightmaps, engine, signal });
          if (visible === false) scenery.visible = false;
          scene.#scenery[index] = scenery;
        }),
      );
    } catch (error) {
      scene.dispose();
      throw error;
    }
    return scene;
  }

  /** The scenery in the scene, in the order it was added. */
  get scenery(): readonly Scenery[] {
    return this.#scenery.filter(Boolean);
  }

  /** Loads a model as scenery and adds it to the scene. */
  async add(source: VRMSource, options: Omit<SceneryLoadOptions, 'engine'> = {}): Promise<Scenery> {
    const scenery = await Scenery.load(source, { ...options, engine: this.engine });
    if (this.#disposed) {
      scenery.dispose();
      throw new Error('VRM.js: the scene was disposed while loading');
    }
    this.#scenery.push(scenery);
    return scenery;
  }

  /** Takes scenery out of the scene and frees it. */
  remove(scenery: Scenery): void {
    const index = this.#scenery.indexOf(scenery);
    if (index < 0) return;
    this.#scenery.splice(index, 1);
    scenery.dispose();
  }

  /** The first scenery with this name. */
  find(name: string): Scenery | undefined {
    return this.scenery.find((s) => s.name === name);
  }

  /** Sets the environment's panorama (see `Engine.setEnvironmentMap`), remembering it for saving. */
  async setEnvironmentMap(image: string | Blob | null): Promise<void> {
    await this.engine.setEnvironmentMap(image);
    this.#environmentMap = image;
  }

  /** Stores the engine's current camera under a name. */
  saveCamera(name: string): void {
    this.cameras[name] = structuredClone(this.engine.camera);
  }

  /** Moves the camera to a named position, over `seconds` (0: at once). */
  useCamera(name: string, seconds = 0): void {
    const camera = this.cameras[name];
    if (!camera) throw new Error(`VRM.js: the scene has no camera ${JSON.stringify(name)}`);
    this.engine.moveCamera(camera, seconds);
  }

  /**
   * The scene as it is now, as a description: `JSON.stringify(scene)` works.
   * A description can only refer to models and images by URL, so what was
   * loaded from files or data is left out; `save()` keeps those too.
   */
  toJSON(): SceneDescription {
    return this.#describe(
      (s) => s.url,
      typeof this.#environmentMap === 'string' ? this.#environmentMap : null,
      (s) => Object.fromEntries(Object.entries(s.source.lightmaps).flatMap(([name, image]) => (typeof image === 'string' || image instanceof URL ? [[name, String(image)]] : []))),
    );
  }

  /**
   * The whole scene as one file: the description plus the models and images
   * it could not refer to by URL (see `SceneSaveOptions.embed`).
   * `Scene.load` reads it back. The file is a zip archive holding
   * `scene.json` and the embedded files, so it can be opened and edited
   * with ordinary tools.
   *
   *   const file = await scene.save();
   *   // offer it as a download, or keep it: localStorage cannot hold it, IndexedDB can
   */
  async save(options: SceneSaveOptions = {}): Promise<Blob> {
    const all = options.embed === 'all';
    const entries: ZipEntry[] = [];
    const page = globalThis.location?.href;
    const absolute = (url: string): string => String(new URL(url, page));
    const urls = new Map<Scenery, string>();
    const lightmaps = new Map<Scenery, Record<string, string>>();
    await Promise.all(
      this.scenery.map(async (s, index) => {
        const { fileName, main, files } = s.source;
        // Baked lighting given as images travels the same way.
        const maps: Record<string, string> = {};
        let count = 0;
        for (const [material, image] of Object.entries(s.source.lightmaps)) {
          const fromUrl = typeof image === 'string' || image instanceof URL;
          if (fromUrl && !all) {
            maps[material] = absolute(String(image));
            continue;
          }
          maps[material] = `lightmaps/${index}/${count++}`;
          entries.push({ name: maps[material], data: await readSource(image) });
        }
        lightmaps.set(s, maps);
        // A .gltf from a URL keeps its URL: its other files are not known here.
        const embed = main !== null || (all && s.url !== null && !/\.gltf([?#]|$)/i.test(s.url));
        if (!embed) {
          urls.set(s, absolute(s.url!));
          return;
        }
        const folder = `scenery/${index}/`;
        entries.push({ name: folder + fileName, data: await readSource(main ?? s.url!) });
        for (const [name, data] of files) entries.push({ name: folder + name, data: await readSource(data) });
        urls.set(s, folder + fileName);
      }),
    );
    let map = typeof this.#environmentMap === 'string' ? absolute(this.#environmentMap) : null;
    if (this.#environmentMap instanceof Blob || (all && typeof this.#environmentMap === 'string')) {
      const name = this.#environmentMap instanceof File ? this.#environmentMap.name : 'map';
      entries.push({ name: `environment/${name}`, data: await readSource(this.#environmentMap) });
      map = `environment/${name}`;
    }
    const description = this.#describe((s) => urls.get(s) ?? null, map, (s) => lightmaps.get(s) ?? {});
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    entries.unshift({ name: 'scene.json', data: new TextEncoder().encode(JSON.stringify(description, null, 2)) });
    return writeZip(entries, 'application/vnd.vrmjs.scene+zip');
  }

  #describe(
    urlOf: (scenery: Scenery) => string | null,
    environmentMap: string | null,
    lightmapsOf: (scenery: Scenery) => Record<string, string>,
  ): SceneDescription {
    const e = this.engine;
    const scenery: SceneryDescription[] = [];
    for (const s of this.scenery) {
      const url = urlOf(s);
      if (!url) continue;
      scenery.push({
        url,
        name: s.name,
        position: [...s.position],
        rotation: [...s.rotation],
        scale: [...s.scale],
        castShadow: s.castShadow,
        receiveShadow: s.receiveShadow,
        ...(s.visible ? {} : { visible: false }),
        ...(s.lightsEnabled ? {} : { lights: false }),
        ...(s.lightIntensity === 1 ? {} : { lightIntensity: s.lightIntensity }),
        ...(Object.keys(lightmapsOf(s)).length ? { lightmaps: lightmapsOf(s), lightmapIntensity: s.source.lightmapIntensity } : {}),
      });
    }
    return structuredClone({
      version: 1 as const,
      background: e.background,
      scenery,
      camera: e.camera,
      cameras: this.cameras,
      light: e.light,
      lights: e.lights,
      ambient: e.ambient,
      hemisphere: e.hemisphere,
      environment: { ...e.environment, ...(environmentMap ? { map: environmentMap } : {}) },
      exposure: e.exposure,
      toneMapping: e.toneMapping,
      fog: e.fog,
      shadow: e.shadow,
    });
  }

  /** Frees the scenery. Lights, environment and camera stay as they are. */
  dispose(): void {
    this.#disposed = true;
    for (const scenery of this.scenery) scenery.dispose();
    this.#scenery.length = 0;
  }
}
