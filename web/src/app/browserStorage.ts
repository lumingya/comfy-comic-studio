/** Browser preferences are optional; workspace documents are saved through the API. */
export const browserStorage = {
  getItem(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Keep the current in-memory preference when storage is disabled or full.
    }
  },
  removeItem(key: string): void {
    try {
      localStorage.removeItem(key);
    } catch {
      // An optional remembered preference must not block the active editor.
    }
  },
};
