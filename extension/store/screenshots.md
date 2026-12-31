# Store screenshots

`screenshots/` holds the pictures for both stores, each exactly 1280×800 PNG.
Upload them in the order of their numbers. They come from the real package in
Chromium, on the demo page in this folder, with sample answers in place of an AI
provider. After a visible change make them again and look at each one:

```bash
npx tsx tests/extension-store-shots.ts --out=extension/store/screenshots
```

| File | What it shows |
|---|---|
| `1-spelling-and-grammar.png` | Mistakes underlined in a text field, with the card of one fix open. Works without the app |
| `2-ai-suggestion.png` | A clearer wording from AI. Needs gloss for Mac |
| `3-my-words.png` | Saved words marked on a page, with a meaning. Needs gloss for Mac |
| `4-settings.png` | The settings page, connected to gloss for Mac |

No device frames, no other brands, no names of people, and nothing the extension
does not do.

## Small promo tile

The dashboard also asks for a 440×280 small promo tile. A plain tile works: the
icon from `extension/icons/icon-128.png` and the word gloss in the brand serif
on the paper colour `#f8f5f0`, with the line "Check your English as you type".
