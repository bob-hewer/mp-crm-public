# Image originals and thumbnails in Go

[Attachments](../../mp-backend/internal/core/storage/attachments.go) check the target and the acting user, stage the original in the `files` namespace, then ask the [image renderer](../../mp-backend/internal/core/storage/image.go) for two PNGs. The same renderer handles an initial upload and a subsequent crop. All three files use the ordinary [file service](GO_STORAGE.md) for private staging, checksums, placement and replication.

## Coordinates and output

A crop has four integer properties. `x` and `y` measure the offset of its top-left pixel from the top left of the original encoded raster. `width` and `height` count pixels. The right and bottom boundaries are exclusive. The editor must map any scaling or display rotation back to those coordinates. The renderer does not apply EXIF orientation. An initial render without a rectangle selects the full image.

A 1200 by 800 original can use `{"x":200,"y":0,"width":800,"height":800}` for a centered square. Both outputs sample this rectangle directly from the original. A later crop can recover details outside the previous rectangle.

| Name | Output |
| --- | --- |
| `small` | PNG with the longest side at most 128 pixels |
| `preview` | PNG with the longest side at most 512 pixels |

The scaler preserves the aspect ratio to the nearest pixel with a minimum dimension of one. It preserves transparency, avoids enlarging small sources and encodes a fresh image without embedding the original file's metadata. The attachment's image value records the original ID and an `image` object containing the decoded `format`, original `width` and `height`, the effective `crop` and both variants. Each variant contains its own `id`, `width` and `height`. File IDs require authorization on every read and bind.

## Limits and failure handling

The renderer accepts JPEG, PNG and WebP decoded from the verified bytes. It checks the stored size before transfer and validates the header before allocating the raster. The maximum is 32 MiB, 8192 pixels on either side and 16,000,000 pixels in total. The configured upload limit also applies to newly staged blobs. At most two rasters are decoded and scaled concurrently per process.

An unsupported or damaged source, an empty crop, a negative origin or a rectangle extending outside the image fails validation. The renderer checks decoded dimensions against the header. Each file read uses the destinations recorded at its upload, so a change of storage assignment leaves the original accessible at its prior location. New variants use the current assignment.

The attachment service registers each generated file as staged before sending bytes to storage. It applies the new image value only after both variants have completed. An interrupted attempt leaves unbound transfers subject to staging cleanup. A cleanup worker uses the file's reserved destinations, including a replica whose write may have completed before an acknowledgement was lost.
