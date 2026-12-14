// ==========================================
// MÓDULO TRK DESATIVADO / REMOVIDO
// ==========================================
(function initDisabledTrackerModule() {
  window.HumanTracker = {
    warmup: () => {},
    reset: () => {},
    updateAndRender: (_videoEl, osdCanvas, osdCtx, uploadFn, _nowMs, _params, _isLandscape) => {
      if (osdCtx && osdCanvas) {
        osdCtx.clearRect(0, 0, osdCanvas.width, osdCanvas.height);
      }
      if (typeof uploadFn === 'function') {
        uploadFn();
      }
    }
  };
})();
