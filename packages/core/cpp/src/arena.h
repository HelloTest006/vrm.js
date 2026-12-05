#pragma once

#include <cstdint>
#include <vector>

namespace vrmjs {

// A contiguous range of elements in an arena.
struct Range {
  uint32_t start = 0;
  uint32_t count = 0;
};

// First-fit allocator over element indices [0, capacity). Freed ranges are
// merged with their neighbours and reused; the high-water mark is the end of
// the last range ever in use, which bounds how much of a GPU buffer must be
// copied when it grows or processed each frame.
class RangeAllocator {
 public:
  // Returns false when the request does not fit; grow() and retry.
  bool allocate(uint32_t count, Range& out) {
    if (count == 0) {
      out = {0, 0};
      return true;
    }
    for (size_t i = 0; i < free_.size(); ++i) {
      if (free_[i].count >= count) {
        out = {free_[i].start, count};
        free_[i].start += count;
        free_[i].count -= count;
        if (free_[i].count == 0) free_.erase(free_.begin() + static_cast<long>(i));
        if (out.start + count > highWater_) highWater_ = out.start + count;
        return true;
      }
    }
    return false;
  }

  void release(const Range& range) {
    if (range.count == 0) return;
    // Insert sorted by start, then merge neighbours.
    size_t i = 0;
    while (i < free_.size() && free_[i].start < range.start) ++i;
    free_.insert(free_.begin() + static_cast<long>(i), range);
    if (i + 1 < free_.size() && free_[i].start + free_[i].count == free_[i + 1].start) {
      free_[i].count += free_[i + 1].count;
      free_.erase(free_.begin() + static_cast<long>(i) + 1);
    }
    if (i > 0 && free_[i - 1].start + free_[i - 1].count == free_[i].start) {
      free_[i - 1].count += free_[i].count;
      free_.erase(free_.begin() + static_cast<long>(i));
    }
  }

  // Extends the arena to `capacity` elements.
  void grow(uint32_t capacity) {
    if (capacity <= capacity_) return;
    release({capacity_, capacity - capacity_});
    capacity_ = capacity;
  }

  uint32_t capacity() const { return capacity_; }
  uint32_t highWater() const { return highWater_; }

 private:
  std::vector<Range> free_;  // sorted, non-adjacent
  uint32_t capacity_ = 0;
  uint32_t highWater_ = 0;
};

}  // namespace vrmjs
