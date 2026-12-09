# AI shadow prices: data explorer

A password-protected data explorer. Only its lock screen can be read without the password: the
explorer's page and scripts (`app/`) and every dataset (`data/`) are encrypted with AES-256-GCM,
under a key derived from the password with PBKDF2-SHA256, and open only in the reader's browser.

These files are built by the project's `scripts/build_site.py`. Rebuild rather than edit them.
