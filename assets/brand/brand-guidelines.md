# Sigilrail brand guidelines

**Sigilrail: The Trust Layer for AI Agents.**
Secondary line: *Connect. Authorize. Verify.*
Positioning: open-source security infrastructure for AI agents, MCP and A2A.

## The mark

The mark is a seal on a rail. Two rails, one coming in at the top and one leaving at the bottom, are joined by a diamond
"sigil": every call that crosses Sigilrail is checked at the seal before it continues. Read together, the rails and the
diamond also form an **S**. The teal core is the verified state.

It is drawn on a 64-unit grid:

| Part | Path | Notes |
|---|---|---|
| Ingress rail | `M32 12H58` | Stroke |
| Egress rail | `M6 52H32` | Stroke |
| Seal | `M32 12 52 32 32 52 12 32Z` | Stroke, mitered corners |
| Core | `M32 23 41 32 32 41 23 32Z` | Fill, Trust Teal |

Stroke width is 6 units. At 32 px and below it is drawn at 8 units inside a 0.75 scale, so the mark stays legible at
16 px.

## Files

| File | Use |
|---|---|
| `logo.svg` | Horizontal lockup, adapts to light and dark (`prefers-color-scheme`) |
| `logo-light.svg` / `logo-dark.svg` | Lockup for light backgrounds / dark backgrounds |
| `logo-mark.svg` | Mark only, adaptive |
| `logo-monochrome.svg` | One colour (Obsidian), for print, embossing and single-colour contexts. Recolour the whole file to one colour if needed. |
| `wordmark.svg`, `wordmark-light.svg`, `wordmark-dark.svg` | Wordmark only |
| `favicon.svg`, `favicon.ico` | Browser icon (16, 32 and 48 px in the `.ico`) |
| `icon-16.png` … `icon-1024.png` | App and avatar icons on an Obsidian tile |
| `readme-banner.svg`, `readme-banner-light.svg`, `readme-banner-dark.svg` | README header, 1280 × 360 |
| `social-preview.png` (and `.svg` source) | GitHub social preview, 1280 × 640 |
| `architecture.svg` | Request-path diagram used in the READMEs |

`-light` means *for light backgrounds* and `-dark` means *for dark backgrounds*.

## Colour

| Token | Hex | Use |
|---|---|---|
| Obsidian | `#090B10` | Primary background, icon tile |
| Graphite | `#11151C` | Raised surfaces |
| Surface | `#1B2029` | Cards, panels |
| Glacier Silver | `#E8EDF5` | Mark and text on dark |
| Muted Silver | `#96A2B3` | Secondary text |
| Quantum Blue | `#7198FF` | Links, post-quantum accents, focus |
| Trust Teal | `#36C9B0` | The core, success, verified state |
| Teal (light backgrounds) | `#0E8C76` | Trust Teal darkened to keep contrast on white |

On light backgrounds the mark and wordmark are Obsidian and the core is `#0E8C76`.

## Typography

- Wordmark: **Geist SemiBold**, lower case `sigilrail`, tracking −0.02 em, converted to outlines in the SVGs so no font
  is needed to display it.
- Interface and documents: Geist (fallback Inter).
- Code: Geist Mono (fallback JetBrains Mono).

The name is written **Sigilrail** in prose and **sigilrail** in the wordmark, commands and URLs. Never "SigilRail" or
"Sigil Rail".

## Clear space and size

- Keep clear space around the lockup equal to the height of the core diamond on every side.
- Minimum size: mark 16 px; lockup 96 px wide; wordmark alone 72 px wide.
- In the lockup the wordmark's baseline sits on the egress rail.

## Don'ts

- Don't recolour the core to anything but Trust Teal (or `#0E8C76` on light backgrounds).
- Don't round the diamond's corners, add gradients, shadows or outlines, or rotate the mark.
- Don't put the dark-background variant on a light background or the other way round.
- Don't rebuild the wordmark in a live font.

## Voice

Plain and exact. Say what is available, what is experimental and what is planned. Security claims must be specific and
checkable. These phrases are not used, in any language: *unhackable*, *military-grade encryption*, *absolutely secure*,
*world's most secure*, *quantum-proof*, *100% quantum safe*. Post-quantum support is described per layer, never as the
whole system having completed a post-quantum migration, and the project states that it has had no independent
third-party security audit until it has.

## Licence

The Sigilrail name and mark identify this project. The artwork in this folder is released with the project under the
[MIT License](../../LICENSE). The fonts used to draw the wordmark are Geist (SIL Open Font License 1.1).
