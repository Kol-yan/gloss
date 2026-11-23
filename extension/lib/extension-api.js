(() => {
  if (globalThis.GlossExtensionApi) return;

  const layer = Object.freeze({
    get api() {
      return globalThis.browser ?? globalThis.chrome ?? null;
    },

    async createContextMenu(properties) {
      const api = this.api;
      if (!api?.contextMenus?.create) return;

      if (globalThis.browser) {
        try {
          await api.contextMenus.create(properties);
        } catch {
          // A missing context-menu permission leaves the extension usable.
        }
        return;
      }

      try {
        await new Promise((resolve) => {
          api.contextMenus.create(properties, () => {
            void api.runtime?.lastError;
            resolve();
          });
        });
      } catch {
        // A missing context-menu permission leaves the extension usable.
      }
    },
  });

  Object.defineProperty(globalThis, "GlossExtensionApi", { value: layer });
})();
