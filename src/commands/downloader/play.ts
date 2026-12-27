import { handlePlayPick, pendingPlay, startPlay } from '../../lib/play.ts'

export { handlePlayPick, pendingPlay }

export default {
  name: 'play',
  desc: 'search YouTube by the full query/title exactly as given (never shorten it or drop words), pick a result, download mp3/mp4',
  aliases: ['yt', 'song'],
  run: startPlay,
} satisfies Command
