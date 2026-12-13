/** Source utilities and bundled clients both live one directory below the package root. */
export const packageRootURL = new URL("../", import.meta.url);
