# Inter variable font

Unmodified normal-style `InterVariable.woff2` from the official [Inter v4.1 release](https://github.com/rsms/inter/releases/tag/v4.1), vendored from [the tagged vendor file](https://github.com/rsms/inter/blob/v4.1/docs/font-files/InterVariable.woff2). Its variable weight range is 100–900. Normal styles and synthesized italics preserve the existing application font coverage; no italic asset is preloaded unnecessarily.

The included, unmodified `LICENSE.txt` is the vendor's SIL Open Font License 1.1 from [the same tag](https://github.com/rsms/inter/blob/v4.1/LICENSE.txt). Keep it with the font when redistributing.

SHA-256:

- `InterVariable.woff2`: `693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3`
- `LICENSE.txt`: `262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a`


The app preloads a Latin subset with text optical sizing and variable weight.
The full face is still available for other scripts. To rebuild the subset
with FontTools 4.61.1 and Brotli 1.2.0, run these commands in this directory.

```sh
fonttools varLib.instancer InterVariable.woff2 opsz=14 --output InterText.woff2
pyftsubset InterText.woff2 --flavor=woff2 --unicodes='U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0300-036F,U+2000-206F,U+20AC,U+2122,U+2190-2193,U+2212,U+2215,U+FEFF,U+FFFD' --no-hinting --output-file=InterLatin.woff2
rm InterText.woff2
```
