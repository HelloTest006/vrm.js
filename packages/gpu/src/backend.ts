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

  destroy(): void;
}
