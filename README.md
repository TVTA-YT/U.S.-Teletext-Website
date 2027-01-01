# The North American Teletext Archive

![images/white-logo-2.png](images/NATA-full_yellow.png)

## Repository Information

This repository contains code and files for a website that hosts information about and pages from decoded North American teletext services plus various other VBI services, such as text services (e.g. ABC PLUS) and EPG data from Gemstar and StarSight.

In this repository are the main HTML pages plus the following directories:

- `css` contains the style sheets for the website, such as the main style sheets. SASS is used in this project.
- `fonts` contains any external fonts used on the site.
- `html` contains all HTML pages except for the `index.html` file.
- `images` contains images used on the site.
- `js` contains the scripts used on the site.
- `worker/src` contains scripts used for the Cloudflare backend.

## Some Background
For the last few years, European teletext has been able to be decoded thanks to software tools such as [VHS-Teletext](https://github.com/ali1234/vhs-teletext). However, due to the different broadcast standards used in both Europe and the U.S. (PAL vs NTSC), there had been no working method to decode North American teletext. Another issue was that North American teletext services utilized two standards: World System Teletext (WST, also used in Europe) and the North American Broadcast Teletext Specification (NABTS). Additionally, teletext was not as popular in North America as it was in Europe.

On August 6, 2026, a milestone was reached: North American teletext could now be properly decoded thanks to the further development of [Decode-Orc](https://github.com/decode-orc/decode-orc), software used to decode LaserDiscs and videotapes transferred via the FM RF method using tools such as [Tape-Decode](https://github.com/namazso/tape-decode-rs). With this development, pages from North American teletext services are being seen for the first time since these pages were transmitted via that specific network's VBI, possibly for the first time ever. Some of the teletext services previously available in North America follow:

| Service | Standard | Country | Network(s) | Date(s)
| :---: | :---: | :---: | :---: | :---: |
| Acquire | WST | U.S. | WGN-TV (Chicago, IL) | Appx. 1990s - 1992
| DaTaVizion | WST | U.S. | Discovery Channel; KICU-TV (San Jose, CA) | Appx. mid-1980s - Appx. 1989
| Electra | WST | U.S. | WKRC-TV (Cincinnati, OH - plus other Taft stations); TBS | 1982 - Jun 11, 1993
| Edutel | NABTS | Canada | TVO | 1980s
| ExtraVision[^1] | NABTS | U.S. | CBS | Apr 16, 1983 - Appx. May 1992
| Keyfax | WST | U.S. | WFLD; TBS | 1981 - Appx. late 1984
| NBC Teletext[^2] | NABTS | U.S. | NBC | May 16, 1983 - Jan 1986
| Scoop (experimental) | Antiope | U.S. | WGBH-TV (Boston, MA) | Appx 1982 - 1983
| SSS CableText (experimental) | WST | U.S. | TBS | Appx. early 1981 - 1983
| SSS CableText/TEMPO Text/SSS Teletext | WST | U.S. | TBS | Jan 1985 - Dec 31, 1997
| Virtext/WGN Teletext | WST | U.S. | WGN-TV (Chicago, IL) | Oct 1980 - Appx. 1990
| WETA Teletext (experimental) | Telidon | U.S. | WETA-TV (Washington, D.C.) | Appx. 1981 - 1983
| Wisconsin Infotext | WST | U.S. | WHA-TV (Wisconsin PBS) | 1980s

[^1]: Experiments were conducted as early as 1979.

[^2]: The service was available on some affiliates before the official launch.

## Overall Purpose

With there being existing software tools to decode European teletext, there are a few websites dedicated to hosting archives of those European services, such as the BBC's Ceefax service. Now, with there being available software to decode North American NABTS and WST services, a proper archival website was needed to host these newly-decoded samples - that's the purpose of this website. The goal is to make these samples widely available to anyone who wants download them or view them with the website's built-in NABTS and WST viewers, plus an image gallery page for viewing decoded pages from each service. Complete samples are provided as ZIP files. Included in the ZIP archives are the decoded images and, depending on the service, a T33 (NABTS) or T34 (WST) file, which contains the raw teletext datastream.

## Various Updates
### Automation
On December 17, 2026, the site was updated to allow for automation of teletext submissions.

### Name Change
As of September 13, 2026, the site name has changed to the "North American Teletext Archive" to be more inclusive for possible future examples from other countries in North America.

### Migration to Cloudflare

As of September 12, 2026, I have migrated the site away from using a GitHub Action that fetched database values from a VPS and exported them into JSON files. The database has migrated to Cloudflare. All requests made to the database will now go through Cloudflare instead of requests being made to pre-generated JSON files. With this change, the PHP directory is now depreciated since PHP is no longer being used to fetch database values from the VPS. The use of the VPS has been retired. Database values will now update instantaneously when a new record is added instead of starting the GitHub Action to update the necessary JSON files.

Created August 10, 2026, 13:50

Updated December 31, 2026, 02:29