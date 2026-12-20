/**
 * World Map Studio — Lightweight Numeric Binary Min-Heap
 *
 * Used by Priority-Flood hydrology, multi-source Dijkstra realm expansion,
 * and terrain-weighted A* pathfinding. Zero allocations per pop.
 */

export class MinHeap {
  private ids: Int32Array;
  private keys: Float64Array;
  private len = 0;

  constructor(initialCapacity = 1024) {
    const cap = Math.max(16, initialCapacity);
    this.ids = new Int32Array(cap);
    this.keys = new Float64Array(cap);
  }

  get size(): number {
    return this.len;
  }

  clear(): void {
    this.len = 0;
  }

  push(id: number, key: number): void {
    if (this.len >= this.ids.length) {
      const nextCap = this.ids.length * 2;
      const nextIds = new Int32Array(nextCap);
      const nextKeys = new Float64Array(nextCap);
      nextIds.set(this.ids);
      nextKeys.set(this.keys);
      this.ids = nextIds;
      this.keys = nextKeys;
    }

    let idx = this.len++;
    this.ids[idx] = id;
    this.keys[idx] = key;

    // Bubble up
    while (idx > 0) {
      const parent = (idx - 1) >>> 1;
      if (this.keys[parent] <= key) {
        break;
      }
      this.ids[idx] = this.ids[parent];
      this.keys[idx] = this.keys[parent];
      this.ids[parent] = id;
      this.keys[parent] = key;
      idx = parent;
    }
  }

  pop(): number {
    if (this.len === 0) return -1;
    const topId = this.ids[0];
    const lastIdx = --this.len;
    if (lastIdx > 0) {
      const movedId = this.ids[lastIdx];
      const movedKey = this.keys[lastIdx];
      let idx = 0;
      const half = this.len >>> 1;

      while (idx < half) {
        let left = (idx << 1) + 1;
        const right = left + 1;
        if (right < this.len && this.keys[right] < this.keys[left]) {
          left = right;
        }
        if (movedKey <= this.keys[left]) {
          break;
        }
        this.ids[idx] = this.ids[left];
        this.keys[idx] = this.keys[left];
        idx = left;
      }

      this.ids[idx] = movedId;
      this.keys[idx] = movedKey;
    }
    return topId;
  }
}
