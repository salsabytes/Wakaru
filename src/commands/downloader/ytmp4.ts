import { makeDownloader } from '../../lib/download/factory.ts'

export default makeDownloader({
  name: 'ytmp4',
  desc: 'download video (mp4) from a YouTube link or search query',
  aliases: ['ytv', 'video'],
  mode: 'video',
  usage: '<video url | query>',
})