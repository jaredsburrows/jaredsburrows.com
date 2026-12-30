# Jared Burrows

> Android and Kotlin engineer with 10+ years building mobile and cloud products
> for Adobe, Google, Microsoft, Nike, NBCUniversal, Yahoo, and Northrop Grumman.

That work includes cross-platform products. I've shipped award-winning apps used
by millions. In open source, I maintain a Gradle plugin, an Android app, and a
cross-platform template in Kotlin Multiplatform. I've spoken at Droidcon and
Gradle Summit.

## Elsewhere

- [Blog](https://blog.jaredsburrows.com) — longer posts, usually about Android
  or Gradle.
- [Mobile apps](https://burrowsapps.com) — Android apps I've published under
  BurrowsApps.
- [GitHub](https://github.com/jaredsburrows) — all of my public repositories.
- [X / Twitter](https://x.com/jaredsburrows) — @jaredsburrows.
- [LinkedIn](https://www.linkedin.com/in/jaredsburrows) — the resume version of
  all this.
- [Stack Overflow](https://stackoverflow.com/users/950427/jared-burrows) —
  where I answer Android questions.

## Experience

- Adobe — Senior Software Engineer, 2025–present. Adobe Premiere for Android.
- NBCUniversal — Android Consultant, 2025. NBCUniversal's Android app, including America's Got Talent voting.
- Nike — Android Consultant, 2024. A cross-platform analytics SDK for the Nike and SNKRS apps.
- Google — Senior Software Engineer, 2018–2023. Messages, Google Home, and Nest for Android.
- Microsoft — Software Engineer II, 2016–2018. Yammer for Android, now Viva Engage.
- Yahoo — Software Engineer, 2015–2016. Flurry's analytics and ads SDK for Android.
- Northrop Grumman — Software Engineer, 2012–2015. Android training apps and simulation software.

## Open source

- [gradle-license-plugin](https://github.com/jaredsburrows/gradle-license-plugin) — Gradle plugin that generates an HTML license report for your project.
- [android-gif-search](https://github.com/jaredsburrows/android-gif-search) — Android GIF search app built with Jetpack Compose, coroutines, Hilt, and Retrofit.
- [kmp-template](https://github.com/jaredsburrows/kmp-template) — Kotlin Multiplatform template for Android, iOS, and web (JS and Wasm).
- [android-gradle-java-app-template](https://github.com/jaredsburrows/android-gradle-java-app-template) — Java Android app template with Gradle, Robolectric, Espresso, and Mockito.

## Talks

Newest first. Slides for all of them are on
[Speaker Deck](https://speakerdeck.com/jaredsburrows).

### The Road to Single Dex

GDG SF Meetup — San Francisco, CA, USA — 2017-11-08.
[Event](https://web.archive.org/web/20230121093345/https://gdg.community.dev/events/details/google-gdg-san-francisco-presents-interns-say-hello-often-the-road-to-single-dex-lean-android-applications/)
· [Slides](https://speakerdeck.com/player/0ed2bc571973430abe73af6c1d82e7cf)

Lean Android applications with small APK sizes and low method counts are hard to come by nowadays as some of the most used libraries such as AppCompat and Play Services continue to grow in size. In an increasingly mobile first world, it is important to try and maintain a lean application in order to avoid loading extra DEX files, slowing down local development builds and increasing the size of the updates you ship to your customers.

This talk is centered around how I was able to lower Yammer for Android’s method count down to a single DEX and will give several tips on how to help you lower the number of methods and overall APK size of your application.

### Make Your Build Great Again

Droidcon — San Francisco, CA, USA — 2017-11-05.
[Event](https://web.archive.org/web/20171019135514/https://sf.droidcon.com/)
· [Slides](https://speakerdeck.com/player/4206b3835eb141ba84cb91cb95cef7f6)
· [Video](https://www.youtube.com/watch?v=rvwAlbtbtmM)

Slow builds have been plaguing Android development since the very beginning, especially for large multi-dex projects. As libraries tend to grow in size and the more libraries an application consumes it will slow down the build, especially when an application goes over the multi-dex limit. Libraries aren't the only thing that can slow down the build, adding many Gradle plugins and repositories can increase the time it takes to configure the Gradle build. This talk will be centered around how I was able to decrease Yammer for Android's Gradle build times by optimizing our use of the Android Gradle plugin and the Gradle setup of our multi-project build and will give several tools and tips on how to help you profile and decrease your build times as well.

### The Road to Single Dex

Gradle Summit — Palo Alto, CA, USA — 2017-06-22.
[Event](https://web.archive.org/web/20170630105307/https://summit.gradle.com/)
· [Slides](https://speakerdeck.com/player/f87003a516e24a9fb11fcc119e535450)
· [Video](https://www.youtube.com/watch?v=ZmI-NZ1akow)

Lean Android applications with small APK sizes and low method counts are hard to come by nowadays as some of the most used libraries such as AppCompat and Play Services continue to grow in size. In an increasingly mobile first world, it is important to try and maintain a lean application in order to avoid loading extra DEX files, slowing down local development builds and increasing the size of the updates you ship to your customers.

This talk is centered around how I was able to lower Yammer for Android’s method count down to a single DEX and will give several tips on how to help you lower the number of methods and overall APK size of your application.

## For agents

- The same talks as structured JSON: [`/api/talks.json`](/api/talks.json),
  described by [`/api/openapi.json`](/api/openapi.json) and advertised in
  [`/.well-known/api-catalog`](/.well-known/api-catalog).
- The same talks over MCP: `POST /mcp`, with the tools `list_talks` and
  `get_talk`, described by [`/mcp/server-card`](/mcp/server-card).
- The same talks over A2A: `POST /a2a`, described by
  [`/.well-known/agent-card.json`](/.well-known/agent-card.json).
- Everything this site offers an agent, in one manifest:
  [`/.well-known/ard.json`](/.well-known/ard.json), also served at
  [`/.well-known/ai-catalog.json`](/.well-known/ai-catalog.json).
- A skill for looking up the talks, in the Agent Skills discovery format:
  [`/.well-known/agent-skills/index.json`](/.well-known/agent-skills/index.json).
- Authentication: none, ever. See [`/auth.md`](/auth.md).
- Crawl and training permissions: [`/robots.txt`](/robots.txt).
- An index of all of the above, in the llms.txt format:
  [`/llms.txt`](/llms.txt).

## Contact

Email: [jaredsburrows@gmail.com](mailto:jaredsburrows@gmail.com)

Security reports: [`/.well-known/security.txt`](/.well-known/security.txt)
