# Third-party software

gloss uses the following direct runtime dependencies. Their licenses remain
applicable to their respective code; the application license is Apache-2.0.

| Package | Version | License | Source |
| --- | --- | --- | --- |
| Next.js | 16.5.3 | MIT | https://github.com/vercel/next.js |
| React | 19.3.1 | MIT | https://github.com/facebook/react |
| React DOM | 19.3.1 | MIT | https://github.com/facebook/react |
| Zod | 4.6.7 | MIT | https://github.com/colinhacks/zod |
| AI SDK (`ai`) | 7.1.18 | Apache-2.0 | https://github.com/vercel/ai |
| AI SDK Gateway (`@ai-sdk/gateway`) | 4.0.179 | Apache-2.0 | https://github.com/vercel/ai |
| ws | 8.23.4 | MIT | https://github.com/websockets/ws |
| harper.js | 3.2.0 | Apache-2.0 | https://github.com/automattic/harper |

Versions and license identifiers above come from the installed package metadata.
`package-lock.json` records the complete dependency tree. Installed packages carry
their upstream license files and notices; retain them when redistributing those
packages or derived bundles.

The Mac app carries an official Node.js runtime. Its license, with the notices of
the software Node.js includes, is in the app at `engine/runtime/LICENSE`.

## Built-in local models

The optional local models are downloaded on request. gloss distributions ship
without the weights. Both listed model artifacts are licensed under Apache-2.0.

- **Qwen3.5 4B Q4_K_M**: GGUF artifact from
  [ggml-org/Qwen3.5-4B-GGUF at the pinned revision](https://huggingface.co/ggml-org/Qwen3.5-4B-GGUF/tree/8d43d974efc48399cb58957ad49c8b26bf5a109c),
  based on Alibaba's [Qwen3.5-4B model](https://huggingface.co/Qwen/Qwen3.5-4B).
- **Gemma 4 E2B Q4_0 IT**: GGUF artifact from
  [google/gemma-4-E2B-it-qat-q4_0-gguf at the pinned revision](https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf/tree/675cff42a74c774d6cb76f76d8eacb49b48c9b93).
  Google's [Gemma 4 licensing information](https://ai.google.dev/gemma/docs/gemma_4_license)
  accompanies the model card.

The desktop app also bundles the official llama.cpp b13368 runtime for Apple
Silicon macOS. It includes `llama-server` and its required dynamic libraries,
licensed under MIT. The staged runtime keeps the upstream license at
`runtime/llama/LICENSE`; the source copy is in `licenses/llama.cpp/LICENSE`.
The archive is pinned by SHA-256
`615d610946ca893197d29d6fe4fced29db4a65aafc06c6883617902cdf8b066c`, matching
the [official release attestation](https://github.com/ggml-org/llama.cpp/attestations/82175942).

## Image processing

The Next.js server uses sharp (Apache-2.0) and, on supported platforms, the
separately replaceable libvips shared library from `@img/sharp-libvips-*`.
This includes `libvips-cpp.8.18.8.dylib` on macOS or
`libvips-cpp.so.8.18.8` on Linux. The browser extension does not ship either.

See the [sharp-libvips v1.3.5 source and build instructions](https://github.com/lovell/sharp-libvips/tree/v1.3.5)
and its [dependency versions](https://github.com/lovell/sharp-libvips/releases/tag/v1.3.5).
Each platform package's README lists its component-specific licenses. These
include LGPL-3.0-or-later for libvips and several of its constituent libraries,
and MPL-1.1 for cairo on platforms that include it. The
[LGPL](licenses/sharp-libvips/LGPL-3.0.txt) and
[GPL](licenses/sharp-libvips/GPL-3.0.txt) texts accompany the server.
When redistributing the shared library, keep its notices and access to the
corresponding source, including build scripts and patches. Recipients may
replace it with a compatible modified build and reverse-engineer the combined
work to debug modifications to the library under the LGPL.

## Google Books Ngram data

The repository's 159,812-entry word-to-band table in
`src/server/learning/priority/frequency-bands-data.ts` is generated from the
Google Books Ngram Viewer English 1-grams, version 20200217, using export parts
15..23 of 24. Source: <https://storage.googleapis.com/books/ngrams/books/datasetsv3.html>.
Google identifies this compilation as licensed under the Creative Commons
Attribution 3.0 Unported License (CC BY 3.0,
<https://creativecommons.org/licenses/by/3.0/>).

Authors of the data (suggested citation on the Ngram Viewer page,
<https://books.google.com/ngrams/info>): Jean-Baptiste Michel, Yuan Kui Shen,
Aviva Presser Aiden, Adrian Veres, Matthew K. Gray, William Brockman, The Google
Books Team, Joseph P. Pickett, Dale Hoiberg, Dan Clancy, Peter Norvig, Jon
Orwant, Steven Pinker, Martin A. Nowak and Erez Lieberman Aiden, "Quantitative
Analysis of Culture Using Millions of Digitized Books", Science (published online
December 16, 2010). Google states on the dataset page: "This compilation is
licensed under a Creative Commons Attribution 3.0 Unported License."

Use in the app: the table orders words for the Next up list and sets the
frequency label in My words. The CC BY 3.0 licence covers the data only and
allows use in an Apache-2.0 application with attribution; the application code
stays Apache-2.0.

The generator sums counts across all years for untagged, lowercase ASCII words;
it excludes part-of-speech-tagged, capitalized and non-letter forms. It assigns
the remaining words to `core`, `common`, `uncommon` and `rare` using thresholds
computed from the manually curated starter entries. Multi-word entries use the
rarest component band. The script `scripts/build-frequency-bands.ts` records
the source part URLs and checksums and reproduces the table. Raw exports are
not stored or redistributed.

The extension does not bundle that full table. Its `writing-shared.js` bundle
contains the compact list from `src/shared/writing/spelling-frequency-words.ts`:
core and common spellings from the table, limited to 3 through 12 characters,
plus 16 listed corpus targets. The source file is a committed literal and has
no retained generator; the repository history does not document the exact
selection procedure for the supplemental targets. A separate notice ships at
`extension/licenses/google-books-ngram-notice.txt` and is listed in the
extension's `licenses/README.txt`.

The Ngram attribution applies to the frequency data. It does not establish the
origin or rights for the curated starter vocabulary, its manually assigned
bands, or the extension list's supplemental target selection.

## Lobe Icons provider logos

The desktop app vendors selected SVG logos from `@lobehub/icons-static-svg`
version `1.104.0`. Source: <https://github.com/lobehub/lobe-icons/tree/5c966bad55cda839d0db663e02a2df169003ff4e/packages/static-svg>.
Package: <https://www.npmjs.com/package/@lobehub/icons-static-svg/v/1.104.0>.
The package is licensed under the MIT License, Copyright (c) 2023 LobeHub.
Its license text is retained at `desktop/public/provider-logos/lobe-icons/LICENSE`.
These logos load from bundled local files; the app does not fetch them from a CDN.
The selected assets include monochrome `groq.svg`, `openai.svg` and `vercel.svg`,
and color variants for Cerebras, DeepSeek, Gemini, Meta, Mistral and OpenRouter.

## Historical test fixture

Commit `37cda71` included a stylesheet from [Backlog.md](https://github.com/MrLesk/Backlog.md)
with [Tailwind CSS 4.1.14](https://github.com/tailwindlabs/tailwindcss/tree/v4.1.14)
in `tests/fixtures/backlog-board-page.css`. Commit `8dc35fc` replaced it
with an original fixture. The following notice covers the earlier copy.

```text
MIT License

Copyright (c) 2025 Backlog.md
Copyright (c) Tailwind Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
