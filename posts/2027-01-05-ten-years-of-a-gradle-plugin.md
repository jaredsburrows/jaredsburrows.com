---
title: What 10 years of maintaining a Gradle plugin taught me
description: Lessons from ten years of gradle-license-plugin, from messy license data and a two-minute dependency walk to a bug that was there from the first release.
---

My blog has a new home, and this is the first post on it. It is about an old project.

In 2016, I wanted an easy way to give credit to the open source libraries that make our apps possible. I couldn't find a Gradle plugin that did that, so I made one.

I released version 0.1.0 of [gradle-license-plugin](https://github.com/jaredsburrows/gradle-license-plugin) on December 21, 2016. You apply it to a project, run a task, and get a report of every open source library you ship and the license it uses:

```kotlin
plugins {
  id("com.jaredsburrows.license") version "0.9.91"
}
```

```bash
./gradlew licenseDebugReport
```

The first version wrote one HTML file for Android projects. Today it also handles Java, Kotlin, and Kotlin Multiplatform, and it writes CSV, JSON, and text too. The idea has not changed. Almost everything I learned came from the details.

## License data is messier than it looks

The plan sounds simple: read each library's POM file and print its license. Then you meet real POM files.

One license can be spelled many ways. For years the plugin matched names and URLs exactly, so every spelling had to be listed by hand. A plain `MIT` was not on the list. The text for CC0 shipped inside the plugin in 2023, but nothing pointed to it, so no report could ever use it. Last August I [replaced the exact matching](https://github.com/jaredsburrows/gradle-license-plugin/pull/843) with rules that normalize a name or URL before looking it up.

A wrong answer is worse than a missing one. Hamcrest declares the "New BSD License", which has three clauses, but links to an old page that projects cite for both the two-clause and three-clause versions. The plugin trusted the link and printed the wrong license in full. It looked right, which is what made it bad. Now [the name wins when the link is ambiguous](https://github.com/jaredsburrows/gradle-license-plugin/pull/846).

## The obvious fix can be the wrong one

A BOM is a list of versions. It contains no code, so it does not belong in a license report. BOMs are published with `pom` packaging, so I tried leaving out everything with that packaging.

That also removed `kotlinx-coroutines-core`, which uses the same packaging and very much contains code. I would have fixed an untidy row by dropping a library that needs to be credited. The [fix that shipped](https://github.com/jaredsburrows/gradle-license-plugin/pull/853) asks Gradle whether something is a platform instead of guessing from its packaging.

## Contributors find what you miss

In early 2024, [@monae](https://github.com/monae) found and fixed a serious slowdown. The plugin walked the dependency graph without remembering where it had been, so a library reached by many paths was processed again for each one. On a complex project, the time grew exponentially.

The [fix](https://github.com/jaredsburrows/gradle-license-plugin/pull/398) was to remember what had already been visited. The test that came with it went from about two minutes to a few seconds.

Nearly twenty other people have contributed code. The first configuration options, ignore rules, and separate report directories for each variant all came from them. Thank you.

## The platform keeps moving

The plugin has outlived JCenter, where it was first published, and the `compile` configuration, which became `implementation` and `api`. I also rewrote it from Groovy to Kotlin, finishing in 2019.

The biggest change was Android Gradle Plugin 9, which removed the variant API the plugin was built on. [Supporting it](https://github.com/jaredsburrows/gradle-license-plugin/pull/791) meant moving to the new one and requiring AGP 8 and JDK 17 or later. That release, 0.9.9, came two years after 0.9.8. If you were waiting for it, thank you for your patience.

## The oldest bug was there on day one

The first README said the report would be copied to `src/main/assets/`. That line contained a bug it took me almost ten years to fix.

An app usually has at least two variants, debug and release, and they can use different libraries. Both wrote to the same file. If you built debug, then release, then debug again, your debug app could contain one set of libraries and a report about the other. Nothing failed, and nothing warned you.

An option for separate directories arrived in 0.9.2, but it was off by default. Last September I [turned it on by default](https://github.com/jaredsburrows/gradle-license-plugin/pull/881). That change will be in 0.10.0. Until then, you can set it yourself:

```kotlin
licenseReport {
  useVariantSpecificAssetDirs = true
}
```

## What I would tell myself in 2016

- **Test against real data.** Checking the plugin against about 1,300 real POM files found bugs that my own examples never would have.
- **Decide which way to fail.** For this plugin, an extra row is untidy. A missing library or a wrong license is a real problem.
- **Choose safe defaults.** An option that fixes a bug does not help people who don't know they have the bug.
- **Use public APIs, and expect them to change anyway.**

If you use the plugin and something in your report looks wrong, please [open an issue](https://github.com/jaredsburrows/gradle-license-plugin/issues). Several of the fixes in this post started as one.
