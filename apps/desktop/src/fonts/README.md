# Bundled terminal fonts

The CSS imports use the pinned Fontsource packages in `apps/desktop/package.json`. Their license texts ship in the About section along with the notices for the following WOFF2 releases from [Programming Fonts](https://github.com/braver/programmingfonts/tree/ef69f08ca765467a69efbab74984fd88aa312f57/fonts/resources).

| Font                                            | Original resource                                    | License                   |
| ----------------------------------------------- | ---------------------------------------------------- | ------------------------- |
| Inconsolata-g by Raph Levien and Leonardo Maffi | `inconsolata-g/inconsolata-g.woff2`                  | SIL Open Font License 1.1 |
| Droid Sans Mono by Steve Matteson               | `droid-sans/droid-sans.woff2`                        | Apache 2.0                |
| DejaVu Sans Mono                                | `dejavu/dejavu.woff2` and `dejavu/dejavu-bold.woff2` | Bitstream Vera and Arev   |

The original fonts are unchanged. Extra glyphs such as Cyrillic or box-drawing characters use a local fallback where necessary.
