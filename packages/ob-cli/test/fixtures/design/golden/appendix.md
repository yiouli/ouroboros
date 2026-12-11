<!-- Generated from design.yaml by ob design render. Edit the source, not this file. -->

# Thumbnailer: appendix

[Review](review.md) · [Implementation](implementation.md)

## Problem

### 1. queue

Measured on the current upload: 1.9 seconds a photo at the median.

Cited in [Problem](review.md#problem).

## Solution

### 2. queue

Resizing in the request was the alternative: simpler, but every upload would wait about two seconds.

Cited in [Solution](review.md#solution).

## Solution › Resize worker

### 3. lib

libvips decodes HEIC as well as JPEG and PNG.
It also keeps memory flat on large photos.

A second paragraph of the same footnote.

Cited in [Resize worker](review.md#resize-worker).

## Implementation

### 4. retries

Five covers the store's brief outages.

Cited in [Thumbnailer: implementation](implementation.md#thumbnailer-implementation).
