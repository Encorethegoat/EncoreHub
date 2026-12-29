(function (global) {
  "use strict";

  global.SHARED_STREAM_DEFAULT_SERVER = "cinezo";

  global.SHARED_STREAM_SERVERS = [
    { id: "cinezo", name: "Cinezo (No Ads)", getUrl: (u, o, d, r) => d ? `https://player.cinezo.live/embed/tv/${u}/${d}/${r}` : `https://player.cinezo.live/embed/movie/${u}` },
    { id: "cinesrc", name: "CineSrc (No Ads)", getUrl: (u, o, d, r) => d ? `https://cinesrc.st/embed/tv/${u}?s=${d}&e=${r}` : `https://cinesrc.st/embed/movie/${u}` },
    { id: "peestream", name: "PeeStream (No Ads)", getUrl: (u, o, d, r) => d ? `https://peestream.in/embed/?tmdbId=${u}&type=show&season=${d}&episode=${r}` : `https://peestream.in/embed/?tmdbId=${u}&type=movie` },
    { id: "flaxmovies", name: "FlaxMovies (No Ads)", getUrl: (u, o, d, r) => d ? `https://flaxmovies.xyz/embed/tv/${u}/${d}/${r}` : `https://flaxmovies.xyz/embed/movie/${u}` },
    { id: "moviesapi", name: "MoviesAPI (No Ads)", getUrl: (u, o, d, r) => d ? `https://moviesapi.to/tv/${u}-${d}-${r}` : `https://moviesapi.to/movie/${u}` },
    { id: "vidlink", name: "VidLink", getUrl: (u, o, d, r) => d ? `https://vidlink.pro/tv/${u}/${d}/${r}` : `https://vidlink.pro/movie/${u}` },
    { id: "vidsrc-embed", name: "VidSrc Embed", imdbRequired: true, getUrl: (u, o, d, r) => d ? `https://vidsrc-embed.ru/embed/tv/${o}-${d}-${r}` : `https://vidsrc-embed.ru/embed/movie/${o}` },
    { id: "videasy", name: "VidEasy", getUrl: (u, o, d, r) => d ? `https://player.videasy.net/tv/${u}/${d}/${r}` : `https://player.videasy.net/movie/${u}` },
    { id: "111movies", name: "111Movies", getUrl: (u, o, d, r) => d ? `https://111movies.com/tv/${u}/${d}/${r}` : `https://111movies.com/movie/${u}` },
    { id: "vidzee", name: "VidZee", getUrl: (u, o, d, r) => d ? `https://player.vidzee.wtf/embed/tv/${u}/${d}/${r}` : `https://player.vidzee.wtf/embed/movie/${u}` },
    { id: "vidsrc", name: "VidSrc", getUrl: (u, o, d, r) => d ? `https://vidsrc.to/embed/tv/${u}/${d}/${r}` : `https://vidsrc.to/embed/movie/${u}` },
    { id: "2embed", name: "2Embed", getUrl: (u, o, d, r) => d ? `https://www.2embed.cc/embedtv/${u}&s=${d}&e=${r}` : `https://www.2embed.cc/embed/${u}` },
    { id: "mapple", name: "Mapple", getUrl: (u, o, d, r) => d ? `https://mapple.uk/watch/tv/${u}-${d}-${r}` : `https://mapple.uk/watch/movie/${u}` },
    { id: "primesrc", name: "PrimeSrc", imdbRequired: true, getUrl: (u, o, d, r) => d ? `https://primesrc.me/embed/tv?imdb=${o}&season=${d}&episode=${r}` : `https://primesrc.me/embed/movie?tmdb=${u}` },
    { id: "multiembed", name: "MultiEmbed", getUrl: (u, o, d, r) => `https://multiembed.mov/?video_id=${u}&tmdb=1${d ? `&s=${d}&e=${r}` : ""}` },
    { id: "autoembed", name: "AutoEmbed", getUrl: (u, o, d, r) => d ? `https://player.autoembed.cc/embed/tv/${u}/${d}/${r}` : `https://player.autoembed.cc/embed/movie/${u}` },
    { id: "vixsrc", name: "VixSrc", getUrl: (u, o, d, r) => d ? `https://vixsrc.to/tv/${u}/${d}/${r}` : `https://vixsrc.to/movie/${u}` },
    { id: "vidlove", name: "VidLove", getUrl: (u, o, d, r) => d ? `https://player.vidlove.cc/embed/tv/${u}/${d}/${r}` : `https://player.vidlove.cc/embed/movie/${u}` },
    { id: "vidfast", name: "VidFast", getUrl: (u, o, d, r) => d ? `https://vidfast.vc/tv/${u}/${d}/${r}` : `https://vidfast.vc/movie/${u}` },
    { id: "filmu", name: "Filmu", getUrl: (u, o, d, r) => d ? `https://embed.filmu.in/tv/${u}/${d}/${r}` : `https://embed.filmu.in/movie/${u}` },
    { id: "vidcore", name: "VidCore", getUrl: (u, o, d, r) => `${d ? `https://vidcore.net/tv/${u}/${d}/${r}` : `https://vidcore.net/movie/${u}`}?theme=%23E50914` },
    { id: "vaplayer", name: "VAPlayer", getUrl: (u, o, d, r) => d ? `https://vaplayer.ru/embed/tv/${u}/${d}/${r}?skin=netflix&color=ff0000` : `https://vaplayer.ru/embed/movie/${u}?skin=netflix&color=ff0000` },
    { id: "vares", name: "Vares", getUrl: (u, o, d, r) => d ? `https://vares.app/tv/${u}/${d}/${r}` : `https://vares.app/movie/${u}` },
    { id: "vidking", name: "VidKing", getUrl: (u, o, d, r) => d ? `https://www.vidking.net/embed/tv/${u}/${d}/${r}` : `https://www.vidking.net/embed/movie/${u}` },
    { id: "vidbolt", name: "VidBolt", getUrl: (u, o, d, r) => d ? `https://vidbolt.xyz/tv/${u}/${d}/${r}` : `https://vidbolt.xyz/movie/${u}` },
    { id: "vidnest", name: "VidNest", getUrl: (u, o, d, r) => d ? `https://vidnest.fun/tv/${u}/${d}/${r}` : `https://vidnest.fun/movie/${u}` },
    { id: "vidsrcsu", name: "VidSrc.su", getUrl: (u, o, d, r) => d ? `https://vidsrc.su/tv/${u}/${d}/${r}?autoplay=true&colour=E50914` : `https://vidsrc.su/movie/${u}?autoplay=true&colour=E50914` },
    { id: "vidgod", name: "VidGod", getUrl: (u, o, d, r) => d ? `https://vidgod.net/tv/${u}/${d}/${r}` : `https://vidgod.net/movie/${u}` },
    { id: "vidsrcme", name: "VidSrc.me", getUrl: (u, o, d, r) => d ? `https://vidsrc.me/embed/tv?tmdb=${u}&season=${d}&episode=${r}` : `https://vidsrc.me/embed/movie?tmdb=${u}` },
    { id: "1embed", name: "1Embed", getUrl: (u, o, d, r) => d ? `https://1embed.cc/embed/tv/${u}/${d}/${r}` : `https://1embed.cc/embed/movie/${u}` }
  ];
})(window);
