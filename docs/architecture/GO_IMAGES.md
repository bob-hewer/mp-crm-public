# Image originals and thumbnails in Go

[Attachments](../../mp-backend/internal/core/storage/attachments.go) check the target and the acting user. For a new record image, the [image renderer](../../mp-backend/internal/core/storage/image.go) decodes a private staging file and prepares two PNGs before the service reserves an upload or writes to either destination. This avoids downloading the original again. The original and both PNGs use the `files` namespace of the ordinary [file service](GO_STORAGE.md) for checksums, placement and replication. On a subsequent crop the renderer reads a verified copy of the saved original.

## Record images in collections

The original and its prepared sizes share one [image directory](GO_STORAGE.md#record-file-layout). The [attachment tree](GO_ATTACHMENTS.md#expand-the-attachment-tree) lists the original once.

An object can have one active `image` field. For example, declare `"picture": {"type": "image", "settings": {"mode": "avatar"}}` in its fields. A reader with field access can discover the mode in the [record schema](QUERY_API_GO.md#record-schema-for-editors). The server binds the mode to the field at metadata publication. A second active image fails publication with `duplicate_image_field`. Archiving or deleting the old field frees the slot. Hiding it or disabling the preview keeps the slot occupied. Use `attachments` for other files, including additional pictures.

| Field mode | Read option | Default | Returned property | Source |
| --- | --- | --- | --- | --- |
| `avatar` | `includeAvatar` | `true` | `avatar` | `small` PNG |
| `cover` | `includeCover` | `false` | `cover` | `preview` PNG |
| `none` or omitted | Neither | Disabled | Omitted | No preview |

[Record reads](RECORDS.md#relation-labels-and-navigation) and [collection queries](QUERY_API_GO.md#query-one-object) use the same image descriptors. Each option applies to the row and its projected links. The option controls the descriptor independently of the field selection in `values`. For example, `{"fields":["name"]}` can fetch a picker label and an avatar without the original image receipt. To edit an image, request the actual field and use the [attachment contract](GO_ATTACHMENTS.md#images-and-avatars).

| Display context | Location of `avatar` or `cover` |
| --- | --- |
| Record or picker candidate | On the row beside `values` |
| Global search | On `items[].row` |
| Single relation | On `row.relationAccess[field]` beside `canOpen` |
| Multiple relation | On each item in `row.values[field]` beside its own `canOpen` |

An absent, disabled or inaccessible image has no descriptor. Each returned descriptor contains the PNG file ID, width and height in pixels. A crop produces new variant IDs. A client can request an image with `GET /api/web/attachments/{id}` or the corresponding `/api/v1` route. The record query returns no bytes or storage URLs. PostgreSQL selects the variant from the stored image metadata with the row or batched target labels. The server checks file read access, metadata visibility, transport restrictions and the row's field and attribute permissions.

### Avatars on closed relations

A [visible relation label](ACL.md) can include its small avatar even when the target row cannot be opened. For a readable target the image field's own grant still applies. A closed link never includes a cover. The following example shows an Order where the user can read the customer label.

```json
{
  "id": "843c85fd-e4f7-49ca-a033-8da8ed9c65e7",
  "version": 4,
  "values": {"customerName": "Acme"},
  "relationAccess": {
    "customer": {
      "canOpen": false,
      "avatar": {"id": "14b07151-5e1c-4c04-a305-fa3ab90b0dcf", "width": 128, "height": 96}
    }
  }
}
```

Render Acme and its avatar without a link. Use the source object, saved source ID and logical field key with the thumbnail ID.

```http
GET /api/web/attachments/14b07151-5e1c-4c04-a305-fa3ab90b0dcf?sourceObject=Order&sourceId=843c85fd-e4f7-49ca-a033-8da8ed9c65e7&sourceField=customer
```

The same parameters work for any displayed member of a multiple relation. Each download rechecks permission to read files and the current projection of that specific source field. The ID must still identify a bound small avatar on the link. A removed link, a new crop or a change of access can invalidate the request. Discard the old preview when that happens. This route returns PNG bytes with the generic filename `avatar.png`. It grants no access to the target, original, larger preview, file metadata or crop operation.

## Coordinates and output

A crop has four integer properties. `x` and `y` measure the offset of its top-left pixel from the top left of the original encoded raster. `width` and `height` count pixels. The right and bottom boundaries are exclusive. The editor must map any scaling or display rotation back to those coordinates. The renderer does not apply EXIF orientation. An initial render without a rectangle selects the full image.

A 1200 by 800 original can use `{"x":200,"y":0,"width":800,"height":800}` for a centered square. Both outputs sample this rectangle directly from the original. A later crop can recover details outside the previous rectangle.

| Name | Output |
| --- | --- |
| `small` | PNG with the longest side at most 128 pixels |
| `preview` | PNG with the longest side at most 512 pixels |

The scaler preserves the aspect ratio to the nearest pixel with a minimum dimension of one. It preserves transparency, avoids enlarging small sources and encodes a fresh image without embedding the original file's metadata. The attachment's image value records the original ID and an `image` object containing the decoded `format`, original `width` and `height`, the effective `crop` and both variants. Each variant contains its own `id`, `width` and `height`. File IDs require authorization on every read and bind.

## Limits and failure handling

Record images accept JPEG, PNG, GIF and WebP. The renderer checks dimensions before allocating the raster and decodes the image data. Recognized filename extensions (`.jpg`, `.jpeg`, `.png`, `.gif` and `.webp`, case insensitive) must match the decoded format. With an absent or unrecognized extension the decoded format decides. WebM video is unsupported. Ordinary file attachments retain their own rules. Personal profile avatars still accept JPEG, PNG and WebP.

The maximum is 32 MiB, 8192 pixels on either side and 16,000,000 pixels in total. The configured upload limit also applies to newly staged blobs. GIFs can contain up to 256 frames with up to 16,000,000 pixels across all frame rectangles. The renderer checks those limits before decoding all frames and uses the first frame on the original canvas for the static PNGs. The stored original retains the animation. At most two images are decoded and scaled concurrently per process.

An unsupported or damaged source, an empty crop, a negative origin or a rectangle extending outside the image fails validation. The renderer checks decoded dimensions against the header. Each file read uses the destinations recorded at its upload, so a change of storage assignment leaves the original accessible at its prior location. New variants use the current assignment.

The attachment service registers each generated file as staged before sending bytes to storage. It applies the new image value only after both variants have completed. An interrupted attempt leaves unbound transfers subject to staging cleanup. A cleanup worker uses the file's reserved destinations, including a replica whose write may have completed before an acknowledgement was lost.
