/**
 * A GPU backend executes the command stream the core emits each frame. It
 * holds no scene knowledge: everything it does is spelled out by the stream
 * (see protocol/commands.json).
 */
export interface GpuBackend {
  readonly kind: 'webgpu' | 'webgl2';

  /** Sets the drawing-buffer size in physical pixels. */
  resize(width: number, height: number): void;

  /**
   * Hands a decoded image to the backend and returns the slot number the
   * core's CreateTexture command refers to. The backend takes ownership:
   * the slot is consumed (and an ImageBitmap closed) once the texture exists.
   */
  registerImage(image: ImageBitmap): number;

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

  /** Resolves when the GPU has finished everything executed so far. */
  finish(): Promise<void>;

  destroy(): void;
}
