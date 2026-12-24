import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // The Mac app and the extension ship on their own, so the only web code they
  // may import is src/shared. The same holds for what src/shared pulls in.
  // `except` lists every allowed path; add one only on purpose.
  {
    rules: {
      "import/no-restricted-paths": ["error", {
        basePath: import.meta.dirname,
        zones: [
          {
            target: ["./desktop", "./extension"],
            from: "./src",
            except: ["./shared"],
            message: "The Mac app and the extension may import only src/shared.",
          },
          {
            target: "./src/shared",
            from: "./src",
            except: ["./shared", "./lib/pronunciation.ts"],
            message: "src/shared also ships in the Mac app and the extension, so it must not import the rest of src.",
          },
        ],
      }],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "desktop/dist/**",
    "desktop/src-tauri/engine/**",
    "desktop/src-tauri/target/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
