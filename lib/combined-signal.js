module.exports = function combinedSignal(lifetime, signal) {
  if (!lifetime || !signal || lifetime === signal) return lifetime || signal;
  return AbortSignal.any([lifetime, signal]);
};
