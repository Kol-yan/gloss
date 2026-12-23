// Release notes are built from commit subjects; see "Commits and releases" in
// AGENTS.md. Checked in CI for every pull request.
const config = {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "header-max-length": [2, "always", 100],
    // Dependency update pull requests put long links in the body.
    "body-max-line-length": [0],
    "footer-max-line-length": [0],
  },
};

export default config;
