import { makeDownloader } from '../../lib/download/factory.ts'

export default makeDownloader({
  name: 'ytmp3',
  desc: 'download audio (mp3) from a YouTube link or search query',
  aliases: ['ytm', 'music'],
  mode: 'audio',
  usage: '<video/song url | query>',
})