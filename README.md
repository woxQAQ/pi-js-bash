# js-bash

Project-local pi extension that overrides the `bash` tool and executes JavaScript with Node.js.

Behavior:
- `bash.command` is JavaScript source, not shell
- network access is allowed
- filesystem access is limited to the current project directory
- temporary scripts are stored in `.pi/tmp/js-bash`
