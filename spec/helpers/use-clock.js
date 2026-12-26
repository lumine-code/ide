"use strict";

// Bind with "using" inside the timed test. The editor must have its real
// timers back before its cleanup hooks cancel native pane timeouts.
module.exports = function useClock(t) {
  const clock = t.mock.timers;
  clock.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  return clock;
};
