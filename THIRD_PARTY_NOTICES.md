# Third-party software

gloss uses the following direct runtime dependencies. Their licenses remain
applicable to their respective code; the application license is AGPL-3.0-only.

| Package | Version | License | Source |
| --- | --- | --- | --- |
| Next.js | 16.4.4 | MIT | https://github.com/vercel/next.js |
| React | 19.3.0 | MIT | https://github.com/facebook/react |
| React DOM | 19.3.0 | MIT | https://github.com/facebook/react |
| Zod | 4.6.7 | MIT | https://github.com/colinhacks/zod |
| harper.js | 3.0.0 | Apache-2.0 | https://github.com/automattic/harper |

Versions and license identifiers above come from the installed package metadata.
`package-lock.json` records the complete dependency tree. Installed packages carry
their upstream license files and notices; retain them when redistributing those
packages or derived bundles.

The container uses the official Node.js image, which includes additional upstream
software and notices. See the Node.js distribution and image for those notices.

## Google Books Ngram data

The repository's 159,812-entry word-to-band table in
`src/server/learning/priority/frequency-bands-data.ts` is generated from the
Google Books Ngram Viewer English 1-grams, version 20200217, using export parts
15..23 of 24. Source: <https://storage.googleapis.com/books/ngrams/books/datasetsv3.html>.
Google identifies this compilation as licensed under the Creative Commons
Attribution 3.0 Unported License (CC BY 3.0,
<https://creativecommons.org/licenses/by/3.0/>).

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
