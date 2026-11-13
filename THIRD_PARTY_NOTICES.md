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

The compact frequency table in `src/server/learning/priority/frequency-bands-data.ts`
is derived from the Google Books Ngram Viewer English 1-grams, version 20200217
(export parts 15..23 of 24). Source: <https://storage.googleapis.com/books/ngrams/books/datasetsv3.html>.
The export compilation is licensed under a Creative Commons Attribution 3.0
Unported License (CC BY 3.0, <https://creativecommons.org/licenses/by/3.0/>);
this notice and the source link in the generated file are the required
attribution. Only the derived word-to-band table ships in the repository: every
all-lower-case untagged ASCII spelling summed across all export years, assigned
to the existing bands `core`, `common`, `uncommon` and `rare`. No export file
is redistributed. The table metadata records the exact source part URLs and
their SHA-256 checksums; `scripts/build-frequency-bands.ts` reproduces it.
