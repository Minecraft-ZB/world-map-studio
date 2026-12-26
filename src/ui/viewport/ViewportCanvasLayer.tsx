/**
 * World Map Studio — High-DPR Canvas 2D Map Layer (`ViewportCanvasLayer.tsx`)
 */

import { memo, type RefObject } from 'react';

interface ViewportCanvasLayerProps {
  canvasRef: RefObject<HTMLCanvasElement | null>;
}

export const ViewportCanvasLayer = memo(function ViewportCanvasLayer({
  canvasRef,
}: ViewportCanvasLayerProps) {
  return (
    <canvas
      ref={canvasRef}
      className="block h-full w-full"
      aria-label="交互式架空世界地图画布"
    />
  );
});
