/* One recognizer per inspector opening. A true return value means the caller
 * should consume this wheel event, even while a flick is below threshold. */
(() => {
  const threshold = 32;  // CSS pixels of deliberate horizontal travel
  const pause = 85;      // separate bursts without a fixed post-step cooldown

  window.openrelifeInspectorGesture = move => {
    let lastTime = -Infinity, stepTime = -Infinity, lastSize = 0;
    let direction = 0, distance = 0, opposite = 0, peak = 0, low = 0;
    let stepped = false;

    return event => {
      if (event.ctrlKey || event.metaKey) return false;
      const x = event.deltaX || 0, y = event.deltaY || 0;
      // Chromium can send either axis for Shift + wheel. Accept a modest
      // diagonal on a trackpad while leaving vertical panel scroll alone.
      const delta = event.shiftKey && Math.abs(y) > Math.abs(x) ? y : x;
      if (!delta || !Number.isFinite(delta) || Math.abs(delta) < Math.abs(y) * 0.8) return false;
      const sign = Math.sign(delta);
      if (event.deltaMode === 1 || event.deltaMode === 2) {
        // Line/page wheels already describe individual notches.
        lastTime = -Infinity;
        move(sign);
        return true;
      }

      const now = event.timeStamp, size = Math.abs(delta), gap = now - lastTime;
      // Equal, spaced pixel steps are common on mice under Chromium. A
      // renewed impulse after a clear decay also starts a fresh flick.
      const notch = gap >= 32 && size >= threshold && size === lastSize;
      const impulse = now - stepTime >= 45 && low <= peak / 2 && size >= Math.max(10, low * 2);
      if (gap >= pause || gap < 0 || (stepped && sign === direction && (notch || impulse))) {
        direction = sign;
        distance = opposite = 0;
        stepped = false;
      }
      lastTime = now;
      lastSize = size;

      if (stepped && sign === direction) {
        opposite = 0;
        if (size >= peak) peak = low = size;
        else low = Math.min(low, size);
        return true;
      }
      if (stepped) {
        // An intentional reversal counts immediately. Small opposite jitter
        // does not unlock the original tail.
        opposite += size;
        if (opposite < threshold) return true;
      } else {
        if (sign !== direction) distance = 0;
        direction = sign;
        distance += size;
        if (distance < threshold) return true;
      }
      stepped = true;
      stepTime = now;
      direction = sign;
      peak = low = size;
      opposite = 0;
      move(sign);
      return true;
    };
  };
})();
