# Kids Approved Videos (MVP)

A Chrome extension for parents to manage the approved videos on their kids' YouTube Kids profiles.

![The video grid on the left, with the add box, channels and watch history results on the right](docs/screenshot.png)

*Shown with made-up demo data.*

## Set up

1. [Download the zip](https://github.com/webrender/youtube-kids-manager/archive/refs/heads/main.zip) and extract it
   somewhere you'll keep it. Chrome runs the extension from that folder.
2. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `yt-kids-manager` folder inside the extracted folder.
4. Click the extension's toolbar icon. The app opens in a tab, and works through a Family Center tab
   (one you already have open, or a pinned one it opens).

You must be signed in at families.youtube.com with the parent account. No cookies or tokens are stored.
The API is unofficial and undocumented, so YouTube can change or break it at any time.

## What it does

- **Add a video or channel** by pasting its link. A channel is not approved itself: random videos from its
  60 most popular are (5 unless you change it), and the whole list is then shuffled so they are mixed in. Shorts, live streams and
  members-only videos are left out.
- **Choose how many videos each channel gets**, from 1 to 30. The number beside a channel takes effect at the next
  refresh. **Videos from each new channel** sets the number for channels you add from then on.
- **Kids' channels you've watched** reads the parent account's own watch history, keeps the videos YouTube marks
  as made for kids, and ranks their channels. Nothing from the history is saved.
- **Refresh videos** swaps each channel's videos for new ones (never any from the last set, nor any you removed
  by hand), then removes and re-adds every approved video in a random order. Videos you added yourself stay.
  If this or adding a channel is interrupted, the button becomes **Finish refresh**.

Channels, their current videos and the order are kept in this browser (`chrome.storage.local`), so use the
extension in one Chrome profile. Removing the extension forgets them; the approved videos stay approved.
YouTube does not report the order the YouTube Kids app uses, so the app may not follow this one.
