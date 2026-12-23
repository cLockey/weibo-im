/**
 * All help text is English on purpose: its readers are agents (ADR-0003, D7). Keep it in
 * sync with `resources/agent-workspace/AGENTS.md`, which is the other document agents read.
 */

const COMMON_OPTIONS = `Common options:
  --server <url>          Base URL of the app; overrides discovery
  --json                  Force JSON output (already the default when stdout is not a TTY)
  -h, --help              Show this help and exit`;

const EXIT_STATUS = `Exit status:
  0  success
  1  the app or Weibo returned an error
  2  invalid arguments
  3  the Weibo IM app is not running
  4  the Weibo session has expired; ask the user to refresh it`;

export const ROOT_USAGE = "Usage: weibo-im <command> [options]";

export const ROOT_HELP = `weibo-im - local access to the Weibo IM desktop app

${ROOT_USAGE}

Commands:
  whoami                  Report the service, the account identity and session validity
  contacts                List conversations
  messages <key>          Read one conversation, oldest message first
  search <query>          Substring search over locally stored history
  watch <key>             Stream newly arrived messages as NDJSON
  image <fid|url>         Download an image attachment through the app image proxy
  files <key>             Find file attachments by date and filename
  download <fid>          Save a file from the active account without opening it
  feed --account <id>     Read following, group or author posts and expand long text
  send                    Send text, images and files through the desktop app

Run "weibo-im <command> --help" for the options of a single command.

${COMMON_OPTIONS}

Conversation keys:
  A key is group:<id> for a group chat or dm:<id> for a direct message thread.
  "weibo-im contacts" prints the key of every conversation.

Output:
  JSON when stdout is not a TTY or when --json is given, an aligned table otherwise.
  "watch" always writes NDJSON, one JSON object per line.
  Tables use UTC. Feed timestamps use ISO 8601 and chat timestamps use Unix seconds.

Server discovery, in order:
  1. --server <url>
  2. $WEIBO_IM_SERVER
  3. the "port" field of $WEIBO_IM_DATA_DIR/runtime.json
     (on macOS, without that variable: ~/Library/Application Support/com.someblue.weibo-im/runtime.json)
  4. http://127.0.0.1:43183
  runtime.json can be stale, so every command first calls /api/desktop/health and refuses
  to continue unless the answer identifies itself as the weibo-im-desktop service.

Upstream status:
  contacts, messages, whoami and watch report an "upstream" block. When its status is
  "unreachable" the rows came from locally stored history and may be stale; the CLI writes
  a warning to stderr and still exits 0, unless Weibo rejected the session (exit 4).

${EXIT_STATUS}

send is the only write command. It submits one request to the local app and never talks
to weibo.com itself. There is still no command that marks a conversation read or changes
settings.
`;

export const SEND_USAGE = "Usage: weibo-im send --key <dm:id|group:id> [--text <text>] [--image <path>] [--file <path>] [--reply-to <id>] [--account <uid:id>] [--verbatim]";

export const SEND_HELP = `Send through the running desktop app. Text is first, then each --image and --file
in the order written. A group reply to someone else with a nickname prefixes one @mention
unless --verbatim is set. A failed or unconfirmed item stops the rest and is not retried.

${SEND_USAGE}

  --key <key>             Conversation key, dm:<id> or group:<id>
  --text <text>           Message body. Blank text alone is rejected. Newlines are kept.
  --image <path>          Send as an image. Repeatable, interleaved with --file.
  --file <path>           Send as a file attachment, even for image extensions.
  --reply-to <id>         Quote a chat message in this conversation. Requires --text.
  --account <uid:id>      Expected desktop account. Omit to use the account that is signed in.
  --verbatim              Send --text exactly, with no automatic group @ prefix.

Stdout is always one JSON object. Diagnostics go to stderr.
Exit 0 when every item is accepted. Exit 1 when an item fails, the receipt is unclear,
or upstream rejects the send. Exit 2 for bad arguments. Exit 3 when the app is not
running. Exit 4 when the login session is no longer valid.

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const WHOAMI_USAGE = "Usage: weibo-im whoami [options]";

export const WHOAMI_HELP = `Report whether the app is running, which account it serves and whether the
Weibo session still works. Combines /api/desktop/health with a conversation read.

${WHOAMI_USAGE}

Fields:
  server        the base URL that discovery settled on
  accountId     "uid:<Weibo UID>", the account namespace of every stored row
  sessionValid  false when Weibo rejected the session
  upstream      status of the last upstream read

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const CONTACTS_USAGE = "Usage: weibo-im contacts [--filter all|unread|group|dm] [--search <text>]";

export const CONTACTS_HELP = `List conversations in the order the app serves them, which follows Weibo. The CLI
filters and searches but never re-sorts, so do not rely on a particular ordering.

${CONTACTS_USAGE}

Options:
  --filter <name>         all (default), unread, group or dm
  --search <text>         case-insensitive substring match on the conversation name
                          and on the preview of its last message

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const MESSAGES_USAGE =
  "Usage: weibo-im messages <group:id|dm:id> [--count N] [--before <mid>] [--all] [--max-pages N]";

export const MESSAGES_HELP = `Read the history of one conversation. Messages are printed oldest first.

${MESSAGES_USAGE}

Options:
  --count <n>             messages per page, 1 to 100, default 20
  --before <mid>          read the page just before this message id; pass the
                          nextCursor of the previous page. The message itself is excluded
  --all                   keep following nextCursor backwards until the conversation
                          starts or --max-pages is reached
  --max-pages <n>         page budget for --all, 1 to 500, default 20

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const FEED_USAGE =
  "Usage: weibo-im feed --account uid:<id> [--group special|<id> | --uid <id>] [--days N] [--search <text>] [--before <cursor>] [--max-pages N]\n" +
  "       weibo-im feed --account uid:<id> --longtext <post-id>";

export const FEED_HELP = `Read the signed-in account's live following feed, newest posts first.

${FEED_USAGE}

Options:
  --account <id>          required account reference from this turn, e.g. uid:123
  --group <id>            special for 特别关注 or a numeric custom group ID
  --uid <id>              one author's profile, mutually exclusive with --group
  --days <n>              include today and the preceding n-1 local calendar days (1 to 31)
  --search <text>         case-insensitive substring in fetched post or repost text
  --before <cursor>       continue the same query using its previous nextCursor
  --max-pages <n>         1 to 20, default 4 with --days and 1 otherwise
  --longtext <post-id>    read one full text by ID instead of a timeline

Only posts visible to this account are available. JSON includes source URLs and ISO
timestamps. If truncated is true, coverage is partial. Continue with nextCursor
when available and deduplicate repeated IDs. Search only covers returned text,
which can be a preview when longText is true.

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const SEARCH_USAGE = "Usage: weibo-im search <query> [--key <group:id|dm:id>] [--count N]";

export const SEARCH_HELP = `Substring search over the history the app has already stored locally. This never
reaches Weibo, so it only finds messages that were fetched at some point.

${SEARCH_USAGE}

Options:
  --key <key>             restrict the search to one conversation
  --count <n>             maximum number of hits, 1 to 100, default 20

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const WATCH_USAGE = "Usage: weibo-im watch <group:id|dm:id> [--interval <seconds>] [--max-polls N]";

export const WATCH_HELP = `Follow a conversation and print each newly arrived message as one line of JSON
(NDJSON), regardless of whether stdout is a TTY.

${WATCH_USAGE}

Options:
  --interval <seconds>    seconds between polls, minimum 2, default 4
  --count <n>             messages per poll, 1 to 100, default 20
  --max-polls <n>         stop after this many polls instead of running until interrupted

Behaviour:
  The first poll only establishes the baseline and prints nothing; use "weibo-im messages"
  for the history. Messages already seen are never printed twice. Any error ends the
  stream with the matching exit status rather than retrying silently.

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const IMAGE_USAGE = "Usage: weibo-im image <fid|https-url> --out <file>";

export const DOWNLOAD_USAGE = "Usage: weibo-im download <fid> [--out <directory>] [--account uid:<id>]";
export const DOWNLOAD_HELP = `Save one file identified by a message in the active account. Max 100 MiB.

${DOWNLOAD_USAGE}

Without --out the desktop saves to Downloads and returns a Markdown link for the
Agent sidebar. --out writes only to that directory, creating it if necessary.
Existing files are never overwritten. Use --account to pin the account from files.
Run files first if the desktop has not seen the message.

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const FILES_USAGE = "Usage: weibo-im files <group:id|dm:id> [--days N] [--search <text>] [--before <mid>] [--max-pages N] [--account uid:<id>]";
export const FILES_HELP = `Find file messages, newest first. No attachment bodies are saved.

${FILES_USAGE}

  --days N         today and N-1 earlier local calendar days (1 to 3650)
  --search text    filename or message substring, case insensitive
  --before mid     continue with the previous nextCursor
  --max-pages N    pages of chat history to read (1 to 500, default 20)
  --account id     require this account, e.g. uid:123

Without --days, scan up to the page budget. Check truncated, nextCursor and
unresolved for incomplete history or missing metadata. Use download with the fid.

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const IMAGE_HELP = `Download one image attachment through the app image proxy and write it to a file.
The proxy is the only path that can authenticate against Weibo media.

${IMAGE_USAGE}

Arguments:
  <fid|https-url>         either the "imageUrl" that messages, search and watch print for
                          a message that carries a picture, or the bare attachment fid
                          embedded in such a URL

Options:
  --out <file>            destination path; required

${COMMON_OPTIONS}

${EXIT_STATUS}
`;
