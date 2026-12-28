# Virus scan of uploads (`FILE_SCAN`)

Kim, 28 Dec 2026. Every file a resident or a staff member uploads can be checked by OPSWAT MetaDefender Cloud **before** it is
stored. It is off until the settings below are set.

## What happens to a file

1. Size and type are checked first (the type from the bytes, never from the name).
2. The bytes go to MetaDefender with `privateprocessing: 1` and `samplesharing: 0`, named `upload.<type>`. The resident's own
   file name is not sent.
3. Only a file it found nothing in is stored (`scan_status: clean`).

| Result | Answer | Stored |
|---|---|---|
| Nothing found | 201, `scan_status: clean` | yes |
| Malware, or suspicious | 422 `FILE_INFECTED` | no |
| Could not be looked into (a password, a damaged file) | 422 `FILE_NOT_CHECKED` | no |
| No answer: network, time limit, daily limit, refused key | 503 `FILE_SCAN_UNAVAILABLE` | no |
| No scanner set up (`FILE_SCAN=none`) | 201, `scan_status: skipped` | yes |

It covers `POST /files` (IDs, selfies, requirements, chat, incident and damage evidence, Balita, banners), center originals and
the spreadsheets of the import pages. Files the server makes itself (exports, data copies) are not scanned, nor is the center
CSV import, which is sent as text. Files stored before the scanner was switched on are not scanned again.

An incident report itself is sent without its photo; the app keeps a photo that got a 503 and sends it later.

## The licence matters

MetaDefender keeps files for an indefinite time unless private scanning is on, and only paying customers can keep a file out of
its sample sharing. **Never use a free key with residents' files.** If MetaDefender says that a file was shared all the same, the
server logs `METADEFENDER_NOT_PRIVATE` and sends no other file until it is restarted (uploads answer 503 meanwhile).

Sending residents' IDs to an outside company also needs the LGU's data protection officer to agree (RA 10173).

### Staging: the free key (Kim, 28 Dec 2026)

`METADEFENDER_ALLOW_SHARING=on` lets a server use a free key: private scanning is not asked for, and a shared file does not stop
the scanner. It is refused with `NODE_ENV=production`. MetaDefender **keeps and shares every file** sent this way, so testers
may upload made-up files only, never their own ID, selfie, photo or video. A free key has 150 scans a day for the whole server;
when they run out, uploads answer 503 until the next day.

## Switching it on

Set on the host, never in the repository:

- `FILE_SCAN=metadefender`
- `METADEFENDER_API_KEY`: the key of a paid licence
- `METADEFENDER_URL`: optional, a regional host
- `FILE_SCAN_TIMEOUT_S`: optional, 45 by default. The app gives an upload 90 seconds in all.

Then upload a made-up photo (it must be stored as `clean`) and the harmless EICAR test text inside a PDF or Word file (it must be
refused). Tried on 28 Dec 2026 with a free key and made-up files on a local server: a photo, a PDF and a Word file were clean, a
Word file with the test text was refused, and each took about 3 seconds. Private scanning with a paid key is not tried yet.

Code: `src/ports/file-scan.ts`, `src/adapters/scan/metadefender.ts`, `src/modules/files/scan.ts`. Tests:
`test/unit/metadefender-scan.test.ts`, `test/routes/file-scan.test.ts`.
