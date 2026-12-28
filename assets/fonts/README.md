# Fonts

The released app uses the Saviv typeface for its interface. It is the author's own design. Its files are
not part of this repository (`.gitignore` leaves them out) and go into the installer only.

With these three files in this folder, a build uses Saviv:

- `Saviv-Regular.woff2` (weight 400)
- `Saviv-SemiBold.woff2` (weight 600)
- `Saviv-ExtraBold.woff2` (weight 800)

Without all three, a build uses the Windows system font; nothing else changes. Every build prints which
font it uses. The installer of the release channel is not built without them, unless it is told to:
`npm run dist -- --system-font`.

The choice is made in `interfaceFont()` in `scripts/build-env.mjs`, the weights are mapped to the files in
`src/renderer/fonts/`, and the place where they go in is `src/renderer/fonts.css`.
`scripts/check-clean.mjs` refuses any font file whose name is not on its `ALLOWED_FONTS` list.
