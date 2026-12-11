<!-- Generated from design.yaml by ob design render. Edit the source, not this file. -->

# Thumbnailer

[Implementation](implementation.md) · [Appendix](appendix.md)

## Overview

| What | In one line |
| --- | --- |
| Uploads return at once | The upload stores the original and queues a resize job |
| Every phone format | One library decodes HEIC as well as JPEG and PNG |

The key idea is to move resizing out of the upload.

## Problem

A shop owner photographs products on a phone and uploads them, one after another. Each storefront page shows a photo at one of three sizes.

```mermaid
sequenceDiagram
  actor O as Shop owner
  participant U as Upload
  O->>U: photo 1
  Note over U: makes three sizes, about two seconds
  U-->>O: done
  O->>U: photo 2
```

| Need | In the owner's words |
| --- | --- |
| Upload without waiting | "I want to send the next photo right away." |
| Any phone's photos | "My phone saves HEIC; my old one saved JPEG." |

The wait comes from making the sizes inside the upload.[[1]](appendix.md#1-queue)

## Goals

- **Fast uploads.** An upload returns in under a second.
- **Every format.** HEIC, JPEG and PNG all produce the three sizes.

Not a goal: **editing photos.** Cropping and filters belong to the storefront editor.

## Requirements

| Kind | Requirement |
| --- | --- |
| Functional | The upload stores the original and returns before any size exists |
| Functional | Every size exists within a minute of the upload |
| Technical | One library decodes HEIC, JPEG and PNG |

## Solution

**Resize in a background worker fed by a queue.** The owner never waits for the sizes.[[2]](appendix.md#2-queue)

```mermaid
flowchart LR
  upload["Upload API"] --> store[("Object store")]
  upload --> queue["Resize queue"] --> worker["Resize worker"] --> store
```

### Use case: upload a photo

The upload adds a resize job and returns.

### Resize worker

**One library for every format.** The worker reads the original and writes the three sizes.[[3]](appendix.md#3-lib)

#### Format decoder

The decoder picks the codec from the file's first bytes, never its name.

##### Why bytes

A phone may name a HEIC file `.jpg`.
