# Cross-origin browser mutation fix

The API supports PUT, PATCH and DELETE, but the previous CORS configuration relied on the plugin's GET/HEAD/POST default. An OPTIONS204 with the correct origin did not authorize the missing browser methods. Same-origin proxy clients could conceal this defect; direct mobile-web/browser writes were affected. POST sign-in was already advertised and is separate from this correction.

The server now explicitly advertises GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS. The configured origin/header allowlists and credentials:false remain unchanged. This permits browser transport only; route authentication, ownership, role/actions, validation and concurrency are still enforced. It does not add new API operations, grants or a schema/data migration. The API version is unchanged; identify this correction by its exact Git revision.

test/routes/cors-methods.test.ts checks every supported browser method for both mobile loopback origins, verifies actual Access-Control-Allow-Methods membership rather than only204, rejects an unlisted origin and confirms unauthenticated PATCH/PUT/DELETE still return401. Existing section regressions remain required before a coordinated source/runtime upgrade. Preserve existing DATA_DIR/uploads and agree any restart with integration owners; prior QA approval does not automatically transfer to a later revision.
