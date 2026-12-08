/**
 * A GPU backend executes the command stream the core emits each frame. It
 * holds no scene knowledge: everything it does is spelled out by the stream
 * (see protocol/commands.json).
 */
/**
 * A floating point image with its mip chain, for an environment map: RGBA
 * half floats (16 bits a channel), top row first, every level down to one
 * texel. For textures in the Rgba16Float format.
 */
export interface FloatImage {
  width: number;
  height: number;
  levels: Uint16Array[];
}

export interface GpuBackend {
  readonly kind: 'webgpu' | 'webgl2';

  /** Sets the drawing-buffer size in physical pixels. */
  resize(width: number, height: number): void;

  /**
   * Hands a decoded image to the backend and returns the slot number the
   * core's CreateTexture command refers to. The backend takes ownership:
   * the slot is consumed (and an ImageBitmap closed) once the texture exists.
   */
  registerImage(image: ImageBitmap | FloatImage): number;

  /**
   * Executes `wordCount` command words starting at `byteOffset` in `memory`
   * (the core's linear memory, which the commands also point into).
   */
  execute(memory: ArrayBuffer, byteOffset: number, wordCount: number): void;

  /**
   * Resolves when the shaders of every pipeline created so far are compiled,
   * so that drawing with them will not stall. It waits without blocking the
   * page. (Backends that cannot tell resolve at once and compile on first use.)
   */
  compiled(): Promise<void>;

  /**
   * Reads back a rectangle of what `execute` last drew to the canvas, as
   * RGBA bytes, top row first (colours as the canvas holds them: sRGB,
   * multiplied by alpha). `x`, `y` are from the top left, in drawing-buffer
   * pixels. Call it right after `execute`, in the same task: once the frame
   * has been handed to the page it is gone.
   */
  readPixels(x: number, y: number, width: number, height: number): Promise<Uint8Array>;

  /** Resolves when the GPU has finished everything executed so far. */
  finish(): Promise<void>;

  destroy(): void;
}
