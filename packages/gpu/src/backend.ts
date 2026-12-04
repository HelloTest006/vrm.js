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
   * Executes `wordCount` command words starting at `byteOffset` in `memory`
   * (the core's linear memory, which the commands also point into).
   */
  execute(memory: ArrayBuffer, byteOffset: number, wordCount: number): void;

  destroy(): void;
}
