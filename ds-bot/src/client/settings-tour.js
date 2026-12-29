// Interactive step-by-step spotlight walkthrough for Settings.
// Highlights actual controls inside `.bt-settings` (`[data-tour="..."]`) with concentric
// framing, a directional coach card, clickable progress dots, and detailed actionable cues.
// Runs once automatically on first open, replays from About DS Bot, and every
// Settings page has its own dedicated section guide.
import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ApiIcon, BlocksIcon, ChatsIcon, ClockIcon, CloseIcon, CompassIcon, ConnectorIcon,
  GaugeIcon, GearIcon, GlobeIcon, InfoIcon, KeyboardIcon, LayersIcon, LockIcon, MicIcon,
  MonitorIcon, OverviewIcon, PaletteIcon, PeopleIcon, PersonIcon, PhoneIcon, PuzzleIcon,
  SearchIcon, SendIcon, ShieldIcon, SlidersIcon, TerminalIcon, WaveIcon,
} from './icons.js'
import { collectFocusableControls, hasRelevantModalMutation } from './focus-trap.js'
import { ESCAPE_PRIORITY, acquireInert, releaseInert, settingsOwnsKeyboard } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'
import { useScrollFade } from './ui/scroll-fade.js'
import { isImeComposing } from './enter-key.js'
import { t } from './i18n.js'
import { ensureManagedStyle } from './managed-style.js'
import { SPRING_SHAPE, SPRING_SLIDE, SPRING_TAP, spring } from './motion.js'
import { ownedPopups } from './popup-ownership.js'
import { STORAGE } from './storage.js'

export const TOUR_SEEN_KEY = STORAGE.settingsTour

const isMac = () => typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent ?? '')

export function canAutoStartTour() {
  if (typeof window === 'undefined') return false
  try {
    if (typeof window.localStorage?.getItem !== 'function') return false
    return window.localStorage.getItem(TOUR_SEEN_KEY) !== '1'
  } catch {
    return false
  }
}

export function markTourSeen() {
  if (typeof window === 'undefined') return
  try {
    window.localStorage?.setItem?.(TOUR_SEEN_KEY, '1')
  } catch {
    // Storage unavailable in restricted browser contexts.
  }
}

const TOUR_ICONS = {
  search: SearchIcon,
  overview: OverviewIcon,
  account: PersonIcon,
  general: GearIcon,
  voice: MicIcon,
  shortcuts: KeyboardIcon,
  appearance: PaletteIcon,
  models: SlidersIcon,
  'bot-models': LayersIcon,
  'local-agents': TerminalIcon,
  'deepseek-services': WaveIcon,
  bots: PeopleIcon,
  groups: ChatsIcon,
  schedules: ClockIcon,
  plugins: PuzzleIcon,
  connectors: ConnectorIcon,
  im: SendIcon,
  phone: PhoneIcon,
  api: ApiIcon,
  computer: MonitorIcon,
  browser: GlobeIcon,
  'web-search': SearchIcon,
  capabilities: BlocksIcon,
  secrets: LockIcon,
  usage: GaugeIcon,
  about: InfoIcon,
  privacy: ShieldIcon,
  feedback: InfoIcon,
  guide: CompassIcon,
}

const SECTION_TOURS = {
  overview: [
    {
      target: 'search',
      icon: 'search',
      badge: 'Quick command',
      title: 'Say what to change',
      cue: 'Describe any change in your own words, or type the name of a setting, Bot, or model to jump straight to it.',
      points: [
        'Change settings directly from the bar — review every proposed edit before applying, and undo in one click.',
        'Type any page, Bot, connector, or plugin name to adjust it in place without leaving your current view.',
      ],
      examples: ['Switch to dark mode', 'Make text larger', 'Add a provider'],
      tip: 'Press {shortcut} from any Settings page to focus this bar.',
    },
    {
      target: 'ov-team',
      icon: 'bots',
      badge: 'Overview',
      title: 'Team snapshot',
      cue: 'See your Bots at a glance, spot any missing API keys, and jump straight into a Bot profile.',
      points: [
        'Click any Bot card to edit its model, instructions, workspace folder, work mode, and permissions.',
        'Click "+ New Bot" to add a specialist, or use the top-right link to open the Team page.',
      ],
    },
    {
      target: 'ov-tiles',
      icon: 'overview',
      badge: 'Overview',
      title: 'Status cards',
      cue: 'Each card summarizes live counts and health across models, extensions, connections, tools, schedules, appearance, and 7-day usage.',
      points: [
        'Click any card to open that domain directly — amber chips highlight items that need attention.',
        'The 7-day usage card tracks recent token volume and opens detailed charts by Bot and model.',
      ],
      fallback: {
        target: 'ov-list',
        icon: 'overview',
        badge: 'Overview',
        title: 'Settings pages',
        cue: 'Browse every Settings section from this list, with live counts and status badges on each row.',
        points: [
          'Tap any row to jump straight to Models, Team, Extensions, Connect, Tools, Appearance, or Usage.',
          'Amber dots highlight missing API keys or pending restarts that need attention.',
        ],
      },
    },
  ],
  account: [
    {
      target: 'account-cloud',
      icon: 'account',
      badge: 'Account',
      title: 'DS Bot account',
      cue: 'Sign in with your DS Bot account to use Official relay for mobile pairing and synced cloud services.',
      points: [
        'Pick a sign-in provider to authenticate in your browser, or paste the callback link if your browser does not return automatically.',
        'Once signed in, manage linked providers or sign out cleanly from this card.',
      ],
      fallback: {
        target: 'account-dsh',
        icon: 'account',
        badge: 'Account',
        title: 'Engine account',
        cue: 'Sign in and manage your connected DeepSeek Harness account from this section.',
        points: [
          'Check your sign-in status, switch accounts, or open Models to configure API keys directly.',
        ],
      },
    },
  ],
  general: [
    {
      target: 'default-model',
      icon: 'general',
      badge: 'General',
      title: 'Default model',
      cue: 'Choose the default model and agent preset that newly created Bots start with.',
      points: [
        'Pick any configured cloud model for new Bots, or click "Reset" to follow the engine default.',
        'Use the Worker routing section below to choose which model or local agent handles delegated work.',
      ],
    },
    {
      target: 'general-basics',
      icon: 'general',
      badge: 'General',
      title: 'Language & behavior',
      cue: 'Tune interface language, Enter key behavior while chatting, and how Settings opens.',
      points: [
        'Choose whether Enter sends messages and whether sending during a run queues or steers the Bot.',
        'Toggle "Always open full settings" to open full pages directly or start from the compact command bar.',
      ],
    },
    {
      target: 'locations',
      icon: 'general',
      badge: 'General',
      title: 'Locations',
      cue: 'Control the default workspace folder your Bots work in and where DS Bot stores local data.',
      points: [
        'Click the Team workspace menu to switch the shared default folder for new Bots and group chats.',
        'Check Data location below to view or relocate your local DS Bot data directory.',
      ],
    },
    {
      target: 'advanced',
      icon: 'general',
      badge: 'General',
      title: 'Advanced',
      cue: 'Expand memory size limits, approval/auxiliary models, learning, and background command timeouts.',
      points: [
        'Adjust team, Bot, and group memory budgets to balance recall depth against prompt size.',
        'Configure how long commands wait before moving to the background and optional approval models.',
      ],
    },
  ],
  voice: [
    {
      target: 'voice-mic',
      icon: 'voice',
      badge: 'Voice',
      title: 'Microphone',
      cue: 'Pick your input microphone, verify system permission, and check live input levels.',
      points: [
        'Choose a specific microphone or follow your system default input device.',
        'Click "Test" to see the live level meter and confirm DS Bot can hear you clearly.',
      ],
    },
    {
      target: 'voice-asr',
      icon: 'voice',
      badge: 'Voice',
      title: 'Speech recognition',
      cue: 'Select which engine transcribes your spoken dictation into text.',
      points: [
        'Use Auto to pick the best ready engine, Local for private on-device dictation, or DeepSeek / OpenAI cloud APIs.',
        'If a local speech model is not downloaded yet, start setup directly from this row.',
      ],
    },
    {
      target: 'voice-tts',
      icon: 'voice',
      badge: 'Voice',
      title: 'Read aloud',
      cue: 'Configure how Bots read replies aloud, including engine, voice timbre, and playback speed.',
      points: [
        'Switch between System voices, DeepSeek, or OpenAI, then pick a voice and drag the speed slider.',
        'Click "Voice preview" to audition your selected voice and speed immediately.',
      ],
    },
    {
      target: 'voice-live',
      icon: 'voice',
      badge: 'Voice',
      title: 'Live voice',
      cue: 'Set up real-time two-way voice conversations with your Bots.',
      points: [
        'Pick Standard (dictation + read-aloud cascade) or low-latency OpenAI Live / Gemini Live engines.',
        'Choose Hands-free (auto voice detection) or Push to talk to control when your microphone sends audio.',
      ],
    },
  ],
  shortcuts: [
    {
      target: 'sc-search',
      icon: 'shortcuts',
      badge: 'Shortcuts',
      title: 'Find & reset shortcuts',
      cue: 'Filter commands by action name or key combination, and reset all custom bindings in one click.',
      points: [
        'Type an action like "settings" or a key like "K" to locate any binding quickly.',
        'Use "Reset all" whenever you want to restore every customized shortcut to its default.',
      ],
    },
    {
      target: 'sc-list',
      icon: 'shortcuts',
      badge: 'Shortcuts',
      title: 'Record custom keys',
      cue: 'Click any key badge to record a new keyboard combination or side mouse button.',
      points: [
        'Press your desired shortcut while recording; conflicts are detected automatically so you can replace or cancel.',
        'Customized shortcuts show a dot and an individual Reset button; scroll down to inspect fixed system shortcuts.',
      ],
      fallback: {
        target: 'sc-search',
        title: 'Clear filter to view shortcuts',
        cue: 'No editable shortcuts match your current filter. Clear the search box above to view and rebind shortcuts.',
      },
    },
  ],
  appearance: [
    {
      target: 'theme-grid',
      icon: 'appearance',
      badge: 'Appearance',
      title: 'Theme',
      cue: 'Switch the overall visual theme and preview every change live in the chat sample above.',
      points: [
        'Click any built-in theme card to switch instantly, or toggle Light, Dark, and System mode above.',
        'Use "New theme" or "Import…" to create your own palette or bring in a VS Code theme.',
      ],
    },
    {
      target: 'accent',
      icon: 'appearance',
      badge: 'Appearance',
      title: 'Accent & colors',
      cue: 'Pick a preset accent swatch or open the color picker on the last swatch for a custom highlight color.',
      points: [
        'The chosen accent updates buttons, active tabs, focus rings, and selection highlights everywhere.',
        'Expand the Colors section below to fine-tune background, sidebar, bubble, and text shades per mode.',
      ],
    },
    {
      target: 'layout',
      icon: 'appearance',
      badge: 'Appearance',
      title: 'Messages & typography',
      cue: 'Customize reading comfort — switch message layouts, adjust column width, and toggle thinking blocks.',
      points: [
        'Choose between Bubble cards and Flat editorial layout, then drag the width slider to fit your screen.',
        'Control whether Bot reasoning blocks stay visible and tune font family, size, line height, and density above.',
      ],
    },
    {
      target: 'motion',
      icon: 'appearance',
      badge: 'Appearance',
      title: 'Motion',
      cue: 'Dial in interface transitions and Bot avatar liveliness to match your preference.',
      points: [
        'Switch interface effects between Full, Reduced, and Off for calmer visuals or lower GPU usage.',
        'Choose Lively, Subtle, or Quiet for Bot avatar animations independently of UI transitions.',
      ],
    },
  ],
  models: [
    {
      target: 'provider-list',
      icon: 'models',
      badge: 'Models',
      title: 'Providers',
      cue: 'Manage every cloud model provider connected to DS Bot from one clean list.',
      points: [
        'Click any provider row to enter or rotate its API key, edit the base URL, and enable or disable models.',
        'Avatars on the right show which Bots currently rely on each provider; amber text flags missing keys.',
      ],
    },
    {
      target: 'provider-add',
      icon: 'models',
      badge: 'Models',
      title: 'Add a provider',
      cue: 'Connect additional cloud model vendors or your own compatible API gateway.',
      points: [
        'Choose from built-in presets or add a custom OpenAI, Anthropic, or Gemini-compatible endpoint.',
        'Once saved, its models immediately appear in every Bot model picker and batch switcher.',
      ],
    },
  ],
  'bot-models': [
    {
      target: 'bm-list',
      icon: 'bot-models',
      badge: 'Models',
      title: 'Select Bots',
      cue: 'Check the Bots whose model you want to update together.',
      points: [
        'Pick individual Bots below or use "Select all" in the control bar to update the whole team at once.',
        "Each row shows each Bot's currently assigned model so you can compare before switching.",
      ],
    },
    {
      target: 'bm-bar',
      icon: 'bot-models',
      badge: 'Models',
      title: 'Choose a model',
      cue: 'Apply a single model across every checked Bot in one click.',
      points: [
        'Open the model picker in this bar to choose any configured cloud model or local agent.',
        "Changes take effect cleanly on each Bot's next turn without interrupting running chats.",
      ],
    },
  ],
  'local-agents': [
    {
      target: 'la-detected',
      icon: 'local-agents',
      badge: 'Models',
      title: 'Local agents',
      cue: 'Run Bots directly through local CLI agents installed on your machine, such as Claude Code, Codex, Antigravity, or Gemini CLI.',
      points: [
        'Click the refresh icon at the bottom to re-scan local CLIs, or click "Sign in" to authenticate via the official flow.',
        'Add multiple accounts per agent and hover over rows to inspect live usage quotas where supported.',
      ],
    },
    {
      target: 'la-add',
      icon: 'local-agents',
      badge: 'Models',
      title: 'Add agent',
      cue: 'Register any custom ACP-compatible CLI command as a local agent.',
      points: [
        'Provide a display name, command, arguments, and optional environment variables.',
        'Registered agents become selectable anywhere you choose a Bot model or worker executor.',
      ],
    },
  ],
  'deepseek-services': [
    {
      target: 'svc-key',
      icon: 'deepseek-services',
      badge: 'Models',
      title: 'DeepSeek API',
      cue: 'Verify that your DeepSeek API key is ready for built-in OCR, speech, and web services.',
      points: [
        'Green status confirms DeepSeek services can authenticate; otherwise click "Providers" to enter your key.',
        'All toggles below share this credential without requiring separate setup.',
      ],
    },
    {
      target: 'svc-ocr',
      icon: 'deepseek-services',
      badge: 'Models',
      title: 'Image and document reading',
      cue: 'Turn on DeepSeek OCR so Bots can extract text and structure from images, screenshots, and documents.',
      points: [
        'Useful whenever a Bot model lacks native vision or needs high-accuracy document text extraction.',
        'Toggle off anytime if you prefer every Bot to rely strictly on its own multimodal model.',
      ],
    },
    {
      target: 'svc-tts',
      icon: 'deepseek-services',
      badge: 'Models',
      title: 'Voice & dictation services',
      cue: 'Enable DeepSeek speech synthesis for reading replies aloud and speech recognition for voice input.',
      points: [
        'Turn on "Read replies aloud" and pick a voice, or enable dictation below for fast voice-to-text.',
        'Fine-tune microphone devices, playback speed, and Live voice engines under General → Voice.',
      ],
    },
  ],
  bots: [
    {
      target: 'main-bot',
      icon: 'bots',
      badge: 'Team',
      title: 'Main Bots',
      cue: 'Choose which Bots hold Main Bot privileges by clicking their pills here.',
      points: [
        'Main Bots can create and edit other Bots and coordinate group chats; you can keep one or several.',
        'At least one Main Bot is always required — when you have multiple, pick which one appears first in the sidebar.',
      ],
    },
    {
      target: 'new-bot',
      icon: 'bots',
      badge: 'Team',
      title: 'New Bot',
      cue: 'Create a new long-lived teammate tailored to a specific role, model, and workspace.',
      points: [
        'Give it a name, role label, instructions, avatar, and model or local agent.',
        'Each Bot keeps its own memory, permissions, and independent conversation history.',
      ],
    },
    {
      target: 'bot-list',
      icon: 'bots',
      badge: 'Team',
      title: 'Bots',
      cue: 'Click any Bot row to inspect or edit its full profile, work mode, and safety settings.',
      points: [
        'Configure instructions, model, thinking level, work mode, Code Mode, workspace folder, and tool permissions.',
        'Mark a Bot as Private to isolate its folder, memory, and chats from the rest of the team.',
      ],
    },
  ],
  groups: [
    {
      target: 'new-group',
      icon: 'groups',
      badge: 'Team',
      title: 'Create group chat',
      cue: 'Bring two or more Bots into one shared room so they can collaborate visibly.',
      points: [
        'Pick the participating Bots, designate a group admin, and choose a shared working folder.',
        'Use @mentions in the group to direct specific Bots while everyone shares context.',
      ],
    },
    {
      target: 'group-list',
      icon: 'groups',
      badge: 'Team',
      title: 'Group chats',
      cue: 'Click any existing group chat to adjust its members, admin, folder, or visibility.',
      points: [
        'Add or remove Bots anytime without losing the group conversation history.',
        'Hide quiet rooms from the sidebar or transfer the group admin role in one click.',
      ],
    },
  ],
  schedules: [
    {
      target: 'new-task',
      icon: 'schedules',
      badge: 'Team',
      title: 'Scheduled tasks',
      cue: 'Automate recurring or one-time prompts so Bots run checks, summaries, and workflows on schedule.',
      points: [
        'Click "+ New task" to pick the target Bot, schedule cadence, and instructions to run.',
        'Pause, trigger manually, or review recent runs for each task directly in the list below.',
      ],
      fallback: {
        target: 'open-plugins',
        icon: 'schedules',
        badge: 'Team',
        title: 'Turn on scheduled tasks',
        cue: 'Enable the scheduler plugin first to run Bot prompts automatically on a schedule.',
        points: [
          'Click the highlighted button to turn on scheduled tasks or open Engine plugins.',
          'Once enabled, you can create recurring reminders, digests, and automated checks here.',
        ],
      },
    },
  ],
  plugins: [
    {
      target: 'plugins-bar',
      icon: 'plugins',
      badge: 'Extensions',
      title: 'Filter & manage plugins',
      cue: 'Browse plugins by category, inspect everything currently installed, or install custom packages.',
      points: [
        'Click the Installed summary to review active plugins in one place.',
        'Click "+ Custom" to install a plugin from an npm package, repository, or custom registry source.',
      ],
    },
    {
      target: 'plugins-browser',
      icon: 'plugins',
      badge: 'Extensions',
      title: 'Browser control',
      cue: 'Choose and toggle the browser plugin that lets Bots open pages, click, and inspect live web apps.',
      points: [
        'Turn Bot Browser on or off directly from this card, or click the card to manage per-Bot access.',
        'If multiple browser plugins are installed, switch the active browser slot cleanly here.',
      ],
      fallback: {
        target: 'plugins-bar',
        icon: 'plugins',
        badge: 'Extensions',
        title: 'Plugin controls',
        cue: 'Use the toolbar to filter categories, review installed plugins, or add custom sources.',
      },
    },
    {
      target: 'plugins-catalog',
      icon: 'plugins',
      badge: 'Extensions',
      title: 'Discover plugins',
      cue: 'Install recommended memory, browser, and capability plugins directly from the catalog.',
      points: [
        'Click any plugin card to read its full details, security tier, and per-Bot access controls.',
        'Third-party or updated plugins ask for explicit approval before running.',
      ],
      fallback: {
        target: 'plugins-custom',
        icon: 'plugins',
        badge: 'Extensions',
        title: 'Add custom plugins',
        cue: 'Install community packages or register your own plugin registry feed here.',
        points: [
          'Paste a package name or repository URL, or add a custom registry JSON source.',
          'Manage updates and removals anytime from Installed plugins.',
        ],
      },
    },
  ],
  connectors: [
    {
      target: 'conn-grid',
      icon: 'connectors',
      badge: 'Extensions',
      title: 'Connectors',
      cue: 'Connect everyday services like Mail, GitHub, Slack, and Notion to your Bots in one streamlined dialog.',
      points: [
        'Click + on any app to sign in with OAuth or enter credentials — status updates immediately on return.',
        'Use category filters above to browse apps, or click a connected app to manage which Bots can use it.',
      ],
      fallback: {
        target: 'conn-custom',
        icon: 'connectors',
        badge: 'Extensions',
        title: 'Add a custom connector',
        cue: 'All recommended apps are already connected — add your own MCP server here anytime.',
      },
    },
    {
      target: 'conn-custom',
      icon: 'connectors',
      badge: 'Extensions',
      title: 'Custom MCP server',
      cue: 'Connect any remote or local MCP server that is not listed in the built-in catalog.',
      points: [
        'Enter the server address — DS Bot automatically detects whether OAuth sign-in is required.',
        'Each connector connects independently without interrupting your other active connections.',
      ],
    },
  ],
  im: [
    {
      target: 'im-platforms',
      icon: 'im',
      badge: 'Connect',
      title: 'Add an IM bot',
      cue: 'Bind your Bots to external messaging platforms so you can chat with them from your daily IM apps.',
      points: [
        'Click any platform below (Telegram, Discord, Slack, Feishu, DingTalk, WeCom, QQ, and more) for guided setup.',
        'Choose which Bot or group chat handles each channel and manage active bindings in one list.',
      ],
    },
  ],
  phone: [
    {
      target: 'phone-server',
      icon: 'phone',
      badge: 'Connect',
      title: 'Connection mode',
      cue: 'Choose how your phone reaches this computer — all traffic stays end-to-end encrypted.',
      points: [
        'Official relay works out of the box with your DS Bot account; Custom relay lets you self-host.',
        'Use Tailscale or SSH tunnel if you prefer direct private network routing with no relay.',
      ],
    },
    {
      target: 'phone-pair',
      icon: 'phone',
      badge: 'Connect',
      title: 'Pair a phone',
      cue: 'Generate a one-time QR code to pair the DS Bot mobile app with this desktop.',
      points: [
        'Click "Turn on & pair" (or "Show QR code") and scan the code inside the DS Bot mobile app.',
        'Review or revoke paired devices anytime in the Paired devices list below.',
      ],
    },
  ],
  api: [
    {
      target: 'api-switch',
      icon: 'api',
      badge: 'Connect',
      title: 'Local API server',
      cue: 'Expose a local API endpoint so scripts, editors, and other local agents can talk to your Bots.',
      points: [
        'Turn on the local API server and optionally enable OpenAI-compatible routing.',
        'The server listens locally on your machine and requires scoped tokens for every request.',
      ],
    },
    {
      target: 'api-add',
      icon: 'api',
      badge: 'Connect',
      title: 'Access tokens',
      cue: 'Issue least-privilege tokens bound to specific Bots and permission scopes.',
      points: [
        'Click "New token", select the allowed target Bots and scopes, and copy the secret once created.',
        'Inspect recent calls in the API activity log below and revoke any token immediately.',
      ],
    },
  ],
  computer: [
    {
      target: 'comp-switch',
      icon: 'computer',
      badge: 'Tools',
      title: 'Computer use',
      cue: 'Allow selected Bots to see your screen and operate desktop apps when you ask them to.',
      points: [
        'Turn on Computer use and grant OS Screen Recording / Accessibility permissions when prompted.',
        'You stay in control: you can stop active computer control immediately at any time.',
      ],
    },
    {
      target: 'comp-bots',
      icon: 'computer',
      badge: 'Tools',
      title: 'Per-Bot permissions',
      cue: 'Decide individually which Bots can observe or control your desktop.',
      points: [
        "Pick each Bot's permission level from its menu so only trusted Bots can drive the mouse and keyboard.",
        'Bots without permission cannot trigger computer actions even if the global switch is on.',
      ],
    },
  ],
  browser: [
    {
      target: 'browser-allow',
      icon: 'browser',
      badge: 'Tools',
      title: 'Browser permissions & cookies',
      cue: 'Control how Bots interact with websites and pre-approve trusted actions.',
      points: [
        'Click "+ Allow action" to pre-approve posting, uploads, downloads, or deletes on specific sites per Bot.',
        'Import browser cookies above when you want a Bot to access sites you are already signed into.',
      ],
    },
  ],
  'web-search': [
    {
      target: 'web-search-pane',
      icon: 'web-search',
      badge: 'Tools',
      title: 'Web search & fetch',
      cue: 'Configure how Bots search the web and read online pages.',
      points: [
        'Pick your preferred search provider or keep Auto to route across available providers seamlessly.',
        'Add provider keys or adjust fetch behavior here whenever a Bot needs up-to-date online facts.',
      ],
      fallback: {
        target: 'search',
      },
    },
  ],
  capabilities: [
    {
      target: 'cap-add',
      icon: 'capabilities',
      badge: 'Tools',
      title: 'Shared capabilities',
      cue: 'Create reusable MCP servers, skills, or capability packs that multiple Bots can share.',
      points: [
        'Click "+ Add capability" to define a shared skill or MCP bundle once instead of configuring every Bot separately.',
        "Enable or disable any shared capability inside each Bot's settings page.",
      ],
    },
  ],
  secrets: [
    {
      target: 'secret-encrypt',
      icon: 'secrets',
      badge: 'Tools',
      title: 'Encryption at rest',
      cue: 'Protect saved secrets on disk with a passphrase so keys are never stored in plain text.',
      points: [
        'Set a passphrase to encrypt the local secrets vault and configure external shell/vault providers below.',
        'Secrets are injected safely only into authorized Bot actions and masked from diagnostics.',
      ],
    },
    {
      target: 'secret-add',
      icon: 'secrets',
      badge: 'Tools',
      title: 'Secrets',
      cue: 'Store API keys, tokens, and credentials once and grant access strictly to the Bots that need them.',
      points: [
        'Click "+ Add a key" to save a secret and choose whether all Bots or only selected Bots may use it.',
        'Bots can also request missing secrets via a secure confirmation card in chat.',
      ],
    },
  ],
  usage: [
    {
      target: 'usage-tabs',
      icon: 'usage',
      badge: 'Usage',
      title: 'Usage analytics',
      cue: 'Monitor token consumption across your entire team, individual Bots, models, and purposes.',
      points: [
        'Switch between Today, 7 days, 30 days, or pick a custom date range from the calendar.',
        'Click any Bot or model breakdown row below to drill into its dedicated usage timeline.',
      ],
    },
  ],
  about: [
    {
      target: 'about-updates',
      icon: 'about',
      badge: 'About DS Bot',
      title: 'Version & updates',
      cue: 'Check for updates, choose Stable or Alpha channels, read release notes, or roll back if needed.',
      points: [
        'Toggle Automatic updates or switch update channels to test upcoming Alpha builds early.',
        'Use "Roll back version" to safely return to a previous compatible release whenever needed.',
      ],
    },
    {
      target: 'about-guide',
      icon: 'guide',
      badge: 'About DS Bot',
      title: 'Settings guide',
      cue: 'Replay the full Settings walkthrough anytime from this row — or use the Guide button on any page.',
      points: [
        'Click "Start" to walk through every core area of DS Bot Settings from the beginning.',
        'You can also press ⌘K / Ctrl K and search "Settings guide" to jump right back here.',
      ],
    },
  ],
  privacy: [
    {
      target: 'privacy-dsbot',
      icon: 'privacy',
      badge: 'Privacy',
      title: 'DS Bot telemetry',
      cue: 'Control optional anonymous usage counts and error reports, and inspect everything ever sent.',
      points: [
        'Toggle usage statistics or error reports off anytime — nothing sensitive or private is ever included.',
        'Click "Show" next to Recently sent data to audit exact JSON payloads, or rotate your anonymous ID.',
      ],
    },
    {
      target: 'privacy-dsh',
      icon: 'privacy',
      badge: 'Privacy',
      title: 'DeepSeek Harness logs',
      cue: 'Manage upstream session-log and feedback-session preferences for DeepSeek Harness.',
      points: [
        'Private Bots and saved secrets are always excluded regardless of these switches.',
        'Use "Reset" if you previously overrode the engine default and want to restore it.',
      ],
    },
  ],
  feedback: [
    {
      target: 'feedback-report',
      icon: 'feedback',
      badge: 'Feedback',
      title: 'Report a problem',
      cue: 'Open a pre-filled GitHub issue with sanitized system and error diagnostics attached.',
      points: [
        'Describe what happened above, preview or copy the diagnostic bundle, and click "Report on GitHub".',
        'API keys, access tokens, and your home folder path are automatically redacted before anything leaves.',
      ],
    },
    {
      target: 'feedback-errors',
      icon: 'feedback',
      badge: 'Feedback',
      title: 'Recent errors',
      cue: 'Review recent model, host, and window errors in one timeline or download the full sanitized log.',
      points: [
        'Click "Download" to save ds-bot-diagnostics.log for troubleshooting or sharing with maintainers.',
        'Click "Clear" once an issue is resolved to start with a clean log.',
      ],
    },
  ],
}

export const hasSectionTour = page => Object.hasOwn(SECTION_TOURS, page)

export function stepsForTour(mode, { hasProviders = true, hasVoice = false } = {}) {
  if (mode === 'full') {
    return [
      {
        page: 'overview',
        target: 'search',
        icon: 'search',
        badge: 'Quick command',
        title: 'Say what to change',
        cue: 'Describe any change in your own words, or type the name of a setting, Bot, or model to jump straight to it.',
        points: [
          'Change settings directly from the bar — review every proposed edit before applying, and undo in one click.',
          'Type any page, Bot, connector, or plugin name to adjust it in place without leaving your current view.',
        ],
        examples: ['Switch to dark mode', 'Make text larger', 'Add a provider'],
        tip: 'Press {shortcut} from any Settings page to focus this bar.',
      },
      hasProviders
        ? {
          page: 'models',
          target: 'provider-list',
          icon: 'models',
          badge: 'Models',
          title: 'Models & providers',
          cue: 'Connect cloud model providers here so your Bots can run on DeepSeek, OpenAI, Anthropic, Gemini, or custom APIs.',
          points: [
            'Click any provider row to enter its API key, customize its endpoint, or manage available models.',
            'Click "+ Add a provider" below to connect another vendor or any OpenAI / Anthropic / Gemini-compatible endpoint.',
            'Other tabs in this section cover Local agents (Claude Code, Codex, Antigravity), batch Bot models, and DeepSeek OCR / voice services.',
          ],
          tip: 'You can interact with the highlighted controls directly while this guide stays open.',
        }
        : {
          page: 'bot-models',
          target: 'bm-bar',
          icon: 'bot-models',
          badge: 'Models',
          title: 'Bot models',
          cue: 'Assign or batch-switch the models powering your Bots from one bar.',
          points: [
            'Check individual Bots below or click "Select all" to update the whole team together.',
            'Pick a model in this bar to apply it across every selected Bot in one click.',
          ],
        },
      {
        page: 'bots',
        target: 'bot-list',
        icon: 'bots',
        badge: 'Team',
        title: 'Your Bot team',
        cue: 'Every Bot is a long-lived teammate with its own instructions, model, workspace folder, work mode, and permissions.',
        points: [
          'Click "+ New Bot" to add a specialist, or click any Bot row to edit its role, model, Code Mode, and privacy.',
          'Main Bots (above) can create and change other Bots and run group chats.',
          'Other tabs in this section cover multi-Bot Group chats and automated Scheduled tasks.',
        ],
      },
      {
        page: 'plugins',
        target: 'plugins-browser',
        icon: 'plugins',
        badge: 'Extensions',
        title: 'Plugins & Connectors',
        cue: 'Give your team browser control, external memory plugins, and one-click connections to everyday apps.',
        points: [
          'Toggle Bot Browser here, or explore recommended plugins and "+ Custom" packages on this page.',
          'The Connectors tab lets you sign in to Mail, GitHub, Slack, Notion, or custom MCP servers in one dialog.',
          'Click the plugin card to inspect its security tier and choose which Bots can access it.',
        ],
        fallback: {
          target: 'plugins-bar',
          icon: 'plugins',
          badge: 'Extensions',
          title: 'Plugins & Connectors',
          cue: 'Install browser and memory plugins or connect external apps and MCP servers for your Bots.',
          points: [
            'Browse plugins by category, inspect Installed plugins, or click "+ Custom" to install a package or registry.',
            'The Connectors tab connects Mail, GitHub, Slack, Notion, or your own MCP server.',
          ],
        },
      },
      {
        page: 'im',
        target: 'im-platforms',
        icon: 'im',
        badge: 'Connect',
        title: 'IM, phone & local API',
        cue: 'Talk to your Bots from your favorite messaging apps, your phone, or external local tools.',
        points: [
          'Click any IM platform below (Telegram, Discord, Slack, Feishu, QQ, and more) to bind a Bot step by step.',
          'The Phone tab pairs the DS Bot mobile app via one-time QR code over Official relay, Custom relay, Tailscale, or SSH.',
          'The API tab issues scoped tokens so other local agents or scripts can call your Bots.',
        ],
      },
      {
        page: 'computer',
        target: 'comp-switch',
        icon: 'computer',
        badge: 'Tools & safety',
        title: 'Tools, browser & secrets',
        cue: 'Enable desktop and browser control with explicit per-Bot permissions and encrypted secret storage.',
        points: [
          "Turn on Computer use and pick each Bot's permission level, or pre-approve specific Browser actions per Bot.",
          'Share reusable MCP servers and skills under Capabilities so multiple Bots can use them.',
          'Store API keys in Secrets with optional passphrase encryption at rest and per-Bot access limits.',
        ],
      },
      {
        page: 'general',
        target: 'default-model',
        icon: 'general',
        badge: 'General',
        title: hasVoice ? 'Defaults, workspace & voice' : 'Defaults & workspace',
        cue: hasVoice
          ? 'Set defaults for new Bots, your team workspace folder, voice engines, and custom keyboard shortcuts.'
          : 'Set defaults for new Bots, your team workspace folder, input behavior, and advanced limits.',
        points: hasVoice
          ? [
            'Pick the default model, agent preset, worker routing, and default team workspace folder.',
            'Choose Enter behavior and whether Settings opens in full view or compact command bar by default.',
            'Other tabs in this section configure Voice (microphone, dictation, read-aloud, live voice) and keyboard Shortcuts.',
          ]
          : [
            'Pick the default model, agent preset, worker routing, and default team workspace folder.',
            'Choose Enter behavior and whether Settings opens in full view or compact command bar by default.',
            'Expand Advanced below to tune memory budgets and background command timeouts.',
          ],
      },
      {
        page: 'appearance',
        target: 'theme-grid',
        icon: 'appearance',
        badge: 'Appearance',
        title: 'Appearance & usage',
        cue: 'Personalize themes, accent colors, fonts, message layout, and motion — and check Usage anytime.',
        points: [
          'Click any theme card to preview live above, or customize accent colors, typography, and Bubble vs Flat layout.',
          'Track token usage by Bot, model, and date range in Usage from the left sidebar.',
          'Replay this full tour anytime from About DS Bot, or click "Guide" on any page for focused help.',
        ],
      },
    ]
  }
  return SECTION_TOURS[mode] ?? []
}

const PAD = 6
const EDGE = 12
const GAP = 12
const CARET_SAFE = 28

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function sameSpot(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  return a.left === b.left
    && a.top === b.top
    && a.width === b.width
    && a.height === b.height
    && a.dialogW === b.dialogW
    && a.dialogH === b.dialogH
    && a.shape === b.shape
}

function findTourTarget(dialogEl, targetKey) {
  if (!dialogEl || !targetKey || typeof dialogEl.querySelector !== 'function') return null
  // The same target can sit in two places (the rail and, at phone width, Overview);
  // the one on screen wins.
  const all = typeof dialogEl.querySelectorAll === 'function' ? [...dialogEl.querySelectorAll(`[data-tour="${targetKey}"]`)] : [dialogEl.querySelector(`[data-tour="${targetKey}"]`)].filter(Boolean)
  return all.find((el) => {
    if (typeof el.getBoundingClientRect !== 'function') return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }) ?? null
}

const MERGED_FALLBACKS = new WeakMap()

function mergedFallbackStep(step) {
  let merged = MERGED_FALLBACKS.get(step)
  if (!merged) {
    merged = {
      ...step,
      points: undefined,
      examples: undefined,
      tip: undefined,
      ...step.fallback,
    }
    MERGED_FALLBACKS.set(step, merged)
  }
  return merged
}

function resolveStep(dialogEl, step) {
  if (!step) return { step: null, targetEl: null }
  const primary = findTourTarget(dialogEl, step.target)
  if (primary || !step.fallback) return { step, targetEl: primary }
  const fallback = findTourTarget(dialogEl, step.fallback.target)
  return fallback ? { step: mergedFallbackStep(step), targetEl: fallback } : { step, targetEl: null }
}

function isTopAskBar(el, rect, dialogRect) {
  if (el.classList?.contains?.('bt-intent-ask')) return true
  if (el.matches?.('.bt-intent-ask')) return true
  // Fallback geometry check for full-width top bar touching the top edge of the console.
  return el.getAttribute?.('data-tour') === 'search'
    && Math.abs(rect.top - dialogRect.top) <= 2
    && rect.width >= dialogRect.width - 16
    && rect.height <= 76
}

export function measureSpotlightElement(dialogEl, el) {
  if (!el || !dialogEl || typeof dialogEl.getBoundingClientRect !== 'function' || typeof el.getBoundingClientRect !== 'function') return null
  const dialogRect = dialogEl.getBoundingClientRect()
  const rect = el.getBoundingClientRect()
  if (dialogRect.width <= 0 || dialogRect.height <= 0 || rect.width <= 0 || rect.height <= 0) return null

  // The top natural-language command bar spans flush across the rounded Settings pane;
  // inset inside the bar so top corners sit concentrically inside the 26px shell and the
  // bottom edge never bleeds over the sidebar or page sheet below.
  if (isTopAskBar(el, rect, dialogRect)) {
    const insetX = dialogRect.width > 768 ? 8 : 6
    const insetY = dialogRect.width > 768 ? 6 : 4
    const left = Math.max(insetX, rect.left - dialogRect.left + insetX)
    const top = Math.max(insetY, rect.top - dialogRect.top + insetY)
    const right = Math.min(dialogRect.width - insetX, rect.right - dialogRect.left - insetX)
    const bottom = Math.min(rect.bottom - dialogRect.top - insetY, dialogRect.height - insetY)
    const width = right - left
    const height = bottom - top
    if (width <= 8 || height <= 8) return null
    return {
      left: Math.round(left),
      top: Math.round(top),
      width: Math.round(width),
      height: Math.round(height),
      dialogW: Math.round(dialogRect.width),
      dialogH: Math.round(dialogRect.height),
      shape: 'bar',
    }
  }

  let rLeft = rect.left
  let rRight = rect.right
  // Inside `.bt-intent`, `.bt-set-card` uses -16px inline margin so row hover surfaces
  // reach past the section heading. Union horizontally with a direct card child so row
  // logos and chevrons never press against the spotlight border.
  let innerCard = null
  if (el.children && typeof el.children[Symbol.iterator] === 'function') {
    for (const child of el.children) {
      if (child.classList?.contains?.('bt-set-card')) { innerCard = child; break }
    }
  } else if (typeof el.querySelector === 'function') {
    innerCard = el.querySelector('.bt-set-card')
  }
  if (innerCard && typeof innerCard.getBoundingClientRect === 'function') {
    const cardRect = innerCard.getBoundingClientRect()
    if (cardRect.width > 0 && cardRect.height > 0) {
      rLeft = Math.min(rLeft, cardRect.left)
      rRight = Math.max(rRight, cardRect.right)
    }
  }

  let left = rLeft - dialogRect.left - PAD
  let top = rect.top - dialogRect.top - PAD
  let right = rRight - dialogRect.left + PAD
  let bottom = rect.bottom - dialogRect.top + PAD

  // Clip against the scroll viewport when the target lives inside `.bt-settings-scroll`
  // so a tall section never highlights over the header or sub-tabs.
  const scrollBox = typeof el.closest === 'function' ? el.closest('.bt-settings-scroll') : null
  if (scrollBox && typeof scrollBox.getBoundingClientRect === 'function') {
    const clip = scrollBox.getBoundingClientRect()
    const clipTop = clip.top - dialogRect.top
    const clipBottom = clip.bottom - dialogRect.top
    const clipLeft = clip.left - dialogRect.left
    const clipRight = clip.right - dialogRect.left
    top = Math.max(top, clipTop + 2)
    bottom = Math.min(bottom, clipBottom - 2)
    left = Math.max(left, clipLeft + 4)
    right = Math.min(right, clipRight - 4)
  } else {
    left = Math.max(left, 4)
    top = Math.max(top, 4)
    right = Math.min(right, dialogRect.width - 4)
    bottom = Math.min(bottom, dialogRect.height - 4)
  }

  const width = right - left
  const height = bottom - top
  if (width <= 8 || height <= 8) return null
  const compact = el.tagName === 'BUTTON' || el.tagName === 'A' || (rect.width <= 240 && rect.height <= 44)
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    height: Math.round(height),
    dialogW: Math.round(dialogRect.width),
    dialogH: Math.round(dialogRect.height),
    shape: compact ? 'compact' : 'card',
  }
}

export function measureSpotlight(dialogEl, targetKey) {
  return measureSpotlightElement(dialogEl, findTourTarget(dialogEl, targetKey))
}

export function computeCardLayout(spot, cardW, cardH) {
  if (!spot) return null
  const { left, top, width, height, dialogW, dialogH } = spot
  const right = left + width
  const bottom = top + height

  // Narrow / mobile viewport: dock cleanly on whichever vertical side clears the spotlight;
  // when a tall spotlight spans most of the viewport, cap height and dock at the bottom so
  // the top rows of the spotlighted section remain visible and tappable.
  // Explicit width: 'auto' overrides the desktop CSS 416px width when dialogW <= 640 inside
  // a slightly wider (>640px) viewport.
  if (dialogW <= 640) {
    const spaceBelow = dialogH - EDGE - (bottom + GAP)
    const spaceAbove = top - GAP - EDGE
    if (spaceBelow >= cardH) {
      return { style: { left: 12, right: 12, bottom: 12, width: 'auto' }, side: 'dock', caretPos: null }
    }
    if (spaceAbove >= cardH) {
      return { style: { left: 12, right: 12, top: 12, width: 'auto' }, side: 'dock', caretPos: null }
    }
    const MIN_MOBILE_CONSTRAINED_H = 240
    if (spaceBelow >= spaceAbove && spaceBelow >= MIN_MOBILE_CONSTRAINED_H) {
      return { style: { left: 12, right: 12, bottom: 12, width: 'auto', maxHeight: Math.round(spaceBelow) }, side: 'dock', caretPos: null }
    }
    if (spaceAbove >= MIN_MOBILE_CONSTRAINED_H) {
      return { style: { left: 12, right: 12, top: 12, width: 'auto', maxHeight: Math.round(spaceAbove) }, side: 'dock', caretPos: null }
    }
    const compactMaxH = Math.min(Math.max(120, dialogH - 2 * EDGE), Math.max(220, Math.min(320, Math.round(dialogH * 0.38))))
    return { style: { left: 12, right: 12, bottom: 12, width: 'auto', maxHeight: compactMaxH }, side: 'dock', caretPos: null }
  }

  const maxLeft = Math.max(EDGE, dialogW - cardW - EDGE)
  const visibleCardH = Math.min(cardH, Math.max(CARET_SAFE * 2, dialogH - 2 * EDGE))
  const maxTop = Math.max(EDGE, dialogH - cardH - EDGE)
  const spotCenterX = left + width / 2
  const spotCenterY = top + height / 2
  const caretXFor = cardLeft => Math.round(clamp(spotCenterX - cardLeft, CARET_SAFE, Math.max(CARET_SAFE, cardW - CARET_SAFE)))
  const caretYFor = cardTop => Math.round(clamp(spotCenterY - cardTop, CARET_SAFE, Math.max(CARET_SAFE, visibleCardH - CARET_SAFE)))

  const alignedLeft = () => {
    // Full-width top bars (e.g. search bar) center cleanly over the content pane so
    // neither the left rail nor the Overview page heading is sliced in half.
    if (width > dialogW * 0.6 || width >= cardW) {
      return Math.round(clamp(spotCenterX - cardW / 2, EDGE, maxLeft))
    }
    // Right-aligned compact controls (e.g. + New Bot, + Custom) right-align cleanly.
    if (right > dialogW - 180) {
      return Math.round(clamp(right - cardW, EDGE, maxLeft))
    }
    return Math.round(clamp(left, EDGE, maxLeft))
  }

  // Narrow left-rail target: place to the right of the spotlight.
  if (left < 220 && width < 260 && right + GAP + cardW <= dialogW - EDGE) {
    const cardLeft = Math.round(right + GAP)
    const cardTop = Math.round(clamp(top, EDGE, maxTop))
    return { style: { left: cardLeft, top: cardTop }, side: 'left', caretPos: caretYFor(cardTop) }
  }
  // Below spotlight.
  if (bottom + GAP + cardH <= dialogH - EDGE) {
    const cardLeft = alignedLeft()
    const cardTop = Math.round(bottom + GAP)
    return { style: { left: cardLeft, top: cardTop }, side: 'top', caretPos: caretXFor(cardLeft) }
  }
  // Above spotlight.
  if (top - GAP - cardH >= EDGE) {
    const cardLeft = alignedLeft()
    const cardTop = Math.round(top - GAP - cardH)
    return { style: { left: cardLeft, top: cardTop }, side: 'bottom', caretPos: caretXFor(cardLeft) }
  }
  // Left of spotlight.
  if (left - GAP - cardW >= EDGE) {
    const cardLeft = Math.round(left - GAP - cardW)
    const cardTop = Math.round(clamp(spotCenterY - cardH / 2, EDGE, maxTop))
    return { style: { left: cardLeft, top: cardTop }, side: 'right', caretPos: caretYFor(cardTop) }
  }
  // Right of spotlight.
  if (right + GAP + cardW <= dialogW - EDGE) {
    const cardLeft = Math.round(right + GAP)
    const cardTop = Math.round(clamp(spotCenterY - cardH / 2, EDGE, maxTop))
    return { style: { left: cardLeft, top: cardTop }, side: 'left', caretPos: caretYFor(cardTop) }
  }
  // If neither side fits the full unclipped height, place cleanly on whichever vertical
  // side offers more room (with bounded maxHeight) so the card never covers the spotlight.
  const spaceBelow = dialogH - EDGE - (bottom + GAP)
  const spaceAbove = top - GAP - EDGE
  const MIN_CONSTRAINED_H = 180
  if (spaceBelow >= spaceAbove && spaceBelow >= MIN_CONSTRAINED_H) {
    const cardLeft = alignedLeft()
    const cardTop = Math.round(bottom + GAP)
    return {
      style: { left: cardLeft, top: cardTop, maxHeight: Math.round(spaceBelow) },
      side: 'top',
      caretPos: caretXFor(cardLeft),
    }
  }
  if (spaceAbove >= MIN_CONSTRAINED_H) {
    const cardLeft = alignedLeft()
    const avail = Math.round(spaceAbove)
    const effectiveH = Math.min(cardH, avail)
    const cardTop = Math.round(top - GAP - effectiveH)
    return {
      style: { left: cardLeft, top: cardTop, maxHeight: avail },
      side: 'bottom',
      caretPos: caretXFor(cardLeft),
    }
  }
  // Fallback inside dialog bottom-right, bounded so short desktop viewports stay scrollable.
  const fallbackMaxH = Math.max(120, dialogH - 2 * EDGE)
  const fallbackTop = Math.round(Math.max(EDGE, dialogH - Math.min(cardH, fallbackMaxH) - EDGE))
  return { style: { left: Math.round(maxLeft), top: fallbackTop, maxHeight: fallbackMaxH }, side: 'dock', caretPos: null }
}

export function placeCard(spot, cardW, cardH) {
  return computeCardLayout(spot, cardW, cardH)?.style ?? null
}

function renderTip(text) {
  if (!text) return null
  const localized = t(text)
  if (!localized.includes('{shortcut}')) return localized
  const parts = localized.split('{shortcut}')
  const shortcut = isMac() ? '⌘K' : 'Ctrl K'
  return parts.map((chunk, i) => (i === 0
    ? chunk
    : h(Fragment, { key: i }, h('kbd', { className: 'bt-tour-kbd' }, shortcut), chunk)))
}

function naturalCardSize(box) {
  if (!box || box.offsetWidth <= 0 || box.offsetHeight <= 0) return null
  const bodyEl = typeof box.querySelector === 'function' ? box.querySelector('.bt-tour-body') : null
  const overflow = bodyEl ? Math.max(0, (bodyEl.scrollHeight ?? 0) - (bodyEl.clientHeight ?? 0)) : 0
  return { width: box.offsetWidth, height: box.offsetHeight + overflow }
}

export function SettingsTour({ tour, currentPage, mountedPages = null, dialogRef, hasProviders, hasVoice = false, onNavigate, onScrollTarget = null, onDismiss }) {
  const steps = useMemo(
    () => (tour ? stepsForTour(tour.mode, { hasProviders, hasVoice }) : []),
    [tour?.mode, hasProviders, hasVoice],
  )
  const tourKey = tour ? `${tour.mode}:${tour.nonce}` : ''
  const [stepState, setStepState] = useState({ key: tourKey, index: 0 })
  if (tourKey === '' && stepState.key !== '') setStepState({ key: '', index: 0 })
  const index = stepState.key === tourKey ? stepState.index : 0
  const [spot, setSpot] = useState(null)
  const [resolvedStep, setResolvedStep] = useState(null)
  const [cardSize, setCardSize] = useState({ width: 416, height: 260 })
  const layerRef = useRef(null)
  const cardRef = useRef(null)
  const bodyRef = useRef(null)
  const dotRefs = useRef([])
  const scrolledRef = useRef('')
  const currentPageRef = useRef(currentPage)
  currentPageRef.current = currentPage
  const onNavigateRef = useRef(onNavigate)
  onNavigateRef.current = onNavigate
  const onScrollTargetRef = useRef(onScrollTarget)
  onScrollTargetRef.current = onScrollTarget

  const active = Boolean(tour && steps.length > 0)
  const step = active ? steps[Math.min(index, steps.length - 1)] : null
  const isLast = active && index >= steps.length - 1
  if (dotRefs.current.length > steps.length) dotRefs.current.length = steps.length
  const stepKey = `${tourKey}:${index}`
  const pageMounted = !step?.page
    || step.page === currentPage
    || (Array.isArray(mountedPages) && mountedPages.includes(step.page))
  const activeSpot = active && step && pageMounted && spot?.key === stepKey ? spot.value : null

  useScrollFade(bodyRef, { axis: 'y', active, syncKey: `${tourKey}:${index}:${cardSize.height}` })

  useLayoutEffect(() => {
    if (active) ensureManagedStyle(SETTINGS_TOUR_CSS, 'settings-tour', { afterLazy: true })
  }, [active])

  const dismiss = useCallback(() => {
    if (tour?.mode === 'full') markTourSeen()
    onDismiss()
  }, [tour?.mode, onDismiss])

  const goTo = useCallback((nextIndex) => {
    if (!active) return
    setStepState({ key: tourKey, index: clamp(nextIndex, 0, steps.length - 1) })
  }, [active, tourKey, steps.length])

  const next = useCallback(() => {
    if (!active) return
    if (isLast) dismiss()
    else setStepState(prev => ({ key: tourKey, index: Math.min((prev.key === tourKey ? prev.index : 0) + 1, steps.length - 1) }))
  }, [active, isLast, dismiss, tourKey, steps.length])

  const prev = useCallback(() => {
    if (!active) return
    setStepState(prev => ({ key: tourKey, index: Math.max(0, (prev.key === tourKey ? prev.index : 0) - 1) }))
  }, [active, tourKey])

  // Keep card dimensions synchronized immediately before paint when step copy changes so
  // above-target placement never overlaps the spotlight for a frame.
  useLayoutEffect(() => {
    if (!active) return undefined
    const box = cardRef.current
    if (!box) return undefined
    const measureCard = () => {
      const nextSize = naturalCardSize(box)
      if (nextSize) {
        setCardSize(prev => (prev.width === nextSize.width && prev.height === nextSize.height ? prev : nextSize))
      }
    }
    measureCard()
    if (typeof ResizeObserver !== 'function') return undefined
    const ro = new ResizeObserver(measureCard)
    ro.observe(box)
    return () => ro.disconnect()
  }, [active, tourKey, index, resolvedStep?.step?.target])

  // Tour sits above SettingsDialog (0) and below dialogs/sheets opened on top of Settings;
  // the coach Dialog below registers its Escape at TOUR priority.
  useLayoutEffect(() => {
    if (!active) return undefined
    const dialog = dialogRef?.current ?? layerRef.current?.closest?.('.bt-settings')
    const doc = dialog?.ownerDocument
    const card = cardRef.current
    const layer = layerRef.current
    if (!doc?.body || !card || !layer) return undefined
    const held = new Set()
    let interactive = [card]
    let disposed = false
    const restore = () => {
      for (const element of held) releaseInert(element)
      held.clear()
    }
    const externalModalOpen = () => !settingsOwnsKeyboard(dialog, doc)
    const allowed = element => interactive.some(root => root.contains(element))
    const sync = () => {
      if (disposed) return
      // Yield inertness and focus-trapping while a higher-layer modal (such as
      // ShortcutsDialog, PresetConfigModal, or a DSH modal) is mounted above Settings.
      if (externalModalOpen()) {
        restore()
        interactive = [card]
        return
      }
      const target = pageMounted ? resolveStep(dialog, step).targetEl : null
      interactive = [target, card].filter(Boolean)
      interactive.push(...ownedPopups(interactive))
      const roots = [layer, ...interactive]
      const nextHeld = new Set()
      const isolate = element => {
        if (roots.includes(element)) return
        if (roots.some(root => element.contains(root))) {
          for (const child of element.children) isolate(child)
        } else {
          nextHeld.add(element)
        }
      }
      isolate(doc.body)
      for (const element of nextHeld) {
        if (!held.has(element)) {
          acquireInert(element)
          held.add(element)
        }
      }
      for (const element of held) {
        if (!nextHeld.has(element)) {
          releaseInert(element)
          held.delete(element)
        }
      }
      if (!allowed(doc.activeElement)) card.focus({ preventScroll: true })
    }
    let syncQueued = false
    const scheduleSync = () => {
      if (disposed || syncQueued) return
      syncQueued = true
      queueMicrotask(() => {
        syncQueued = false
        if (!disposed) sync()
      })
    }
    const onFocus = () => {
      // React autofocus runs before the enclosing portal's ref has been attached.
      scheduleSync()
    }
    const onTab = event => {
      if (event.key !== 'Tab') return
      if (externalModalOpen()) return
      sync()
      const controls = collectFocusableControls(interactive, doc)
      event.preventDefault()
      event.stopPropagation()
      const current = controls.indexOf(doc.activeElement)
      const nextIndex = current < 0 ? (event.shiftKey ? controls.length - 1 : 0) : (current + (event.shiftKey ? -1 : 1) + controls.length) % controls.length
      const nextEl = controls[nextIndex] ?? card
      if (nextEl !== card && !card.contains(nextEl)) {
        if (dialog.contains(nextEl)) onScrollTargetRef.current?.()
        nextEl.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      }
      nextEl.focus({ preventScroll: true })
    }
    sync()
    const onMutate = (records) => {
      if (disposed || !hasRelevantModalMutation(records, doc)) return
      scheduleSync()
    }
    let observer = null
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(onMutate)
      observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-leaving', 'aria-modal', 'role'] })
    }
    doc.addEventListener('focusin', onFocus, true)
    doc.addEventListener('keydown', onTab, true)
    return () => {
      disposed = true
      observer?.disconnect()
      doc.removeEventListener('focusin', onFocus, true)
      doc.removeEventListener('keydown', onTab, true)
      restore()
    }
  }, [active, tourKey, step, pageMounted, currentPage, resolvedStep?.step?.target, resolvedStep?.targetEl, dialogRef])

  useEffect(() => {
    if (!active || typeof window === 'undefined') return undefined
    const onKeyDown = (event) => {
      if (event.defaultPrevented || isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return
      const dialog = dialogRef?.current ?? layerRef.current?.closest?.('.bt-settings')
      if (!settingsOwnsKeyboard(dialog, dialog?.ownerDocument)) return
      const targetEl = event.target
      const tag = targetEl?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || targetEl?.isContentEditable) return
      if (targetEl?.closest?.('[role="tab"],[role="tablist"],[role="menu"],[role="menubar"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="listbox"],[role="option"],[role="slider"],[role="spinbutton"],[role="radiogroup"],[role="radio"],[role="combobox"],[role="textbox"],[role="searchbox"],[role="grid"],[role="tree"],[role="toolbar"],.bt-seg,.bt-menu,.bt-anchors,[data-recording]')) return
      if (event.key === 'ArrowRight') { event.preventDefault(); next() }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); prev() }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, next, prev, dialogRef])

  // Cross-page tour steps switch pages only when entering a step.
  useEffect(() => {
    if (!active || !step?.page || step.page === currentPageRef.current) return
    onNavigateRef.current(step.page)
  }, [active, tourKey, index, step?.page])

  // Measure target element & keep spotlight glued on scroll, resize, CSS transitions,
  // animations, visibility flips, and async page mounts.
  useLayoutEffect(() => {
    if (!active || !step) { scrolledRef.current = ''; setSpot(null); setResolvedStep(null); return undefined }
    if (!pageMounted) { setSpot(null); setResolvedStep(null); return undefined }
    const dialogEl = dialogRef?.current ?? layerRef.current?.closest?.('.bt-settings')
    if (!dialogEl) { setSpot(null); return undefined }

    let raf = 0
    let observedTarget = null
    let resizeObserver = null
    const sync = () => {
      const nextSize = naturalCardSize(cardRef.current)
      if (nextSize) {
        setCardSize(prev => (prev.width === nextSize.width && prev.height === nextSize.height ? prev : nextSize))
      }
      // Scroll off-screen targets into view BEFORE clipping against `.bt-settings-scroll`.
      const resolved = resolveStep(dialogEl, step)
      const shown = resolved.step ?? step
      setResolvedStep(prev => (prev?.key === stepKey && prev.step === shown && prev.targetEl === resolved.targetEl
        ? prev
        : { key: stepKey, step: shown, targetEl: resolved.targetEl }))
      if (resizeObserver && observedTarget !== resolved.targetEl) {
        if (observedTarget) resizeObserver.unobserve(observedTarget)
        observedTarget = resolved.targetEl
        if (observedTarget) resizeObserver.observe(observedTarget)
      }
      const targetKey = `${stepKey}:${shown.target}`
      if (resolved.targetEl && scrolledRef.current !== targetKey) {
        scrolledRef.current = targetKey
        onScrollTargetRef.current?.()
        resolved.targetEl.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      }
      const measured = measureSpotlightElement(dialogEl, resolved.targetEl)
      setSpot(prev => (prev?.key === stepKey && sameSpot(prev.value, measured) ? prev : { key: stepKey, value: measured }))
    }
    const schedule = () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      if (typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(sync)
      else sync()
    }
    const onMutate = (records) => {
      const layer = layerRef.current
      if (layer && Array.isArray(records) && records.every(record => layer.contains?.(record.target))) return
      schedule()
    }

    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(schedule)
      resizeObserver.observe(dialogEl)
    }
    sync()
    // Re-measure after dialog/page entrance transforms finish (SPRING_SHAPE + stagger).
    const settleTimer = setTimeout(sync, 580)
    window.addEventListener?.('resize', schedule)
    dialogEl.addEventListener?.('scroll', schedule, true)
    dialogEl.addEventListener?.('animationend', schedule, true)
    dialogEl.addEventListener?.('transitionend', schedule, true)
    let observer = null
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(onMutate)
      observer.observe(dialogEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] })
    }
    return () => {
      clearTimeout(settleTimer)
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      window.removeEventListener?.('resize', schedule)
      dialogEl.removeEventListener?.('scroll', schedule, true)
      dialogEl.removeEventListener?.('animationend', schedule, true)
      dialogEl.removeEventListener?.('transitionend', schedule, true)
      observer?.disconnect()
      resizeObserver?.disconnect()
    }
  }, [active, step, pageMounted, currentPage, dialogRef, tourKey, index, stepKey])

  const layout = computeCardLayout(activeSpot, cardSize.width, cardSize.height)
  const effectiveCardH = layout?.style?.maxHeight ? Math.min(cardSize.height, layout.style.maxHeight) : cardSize.height
  const dockCardTop = activeSpot && layout?.side === 'dock'
    ? (layout.style.top ?? (activeSpot.dialogH - EDGE - effectiveCardH))
    : null
  const dockAtBottom = dockCardTop !== null
    && (layout.style.bottom !== undefined || dockCardTop + effectiveCardH >= activeSpot.dialogH - EDGE - 2)
  const rawBottomReserve = active && activeSpot && dockAtBottom
    && activeSpot.top + activeSpot.height + GAP > dockCardTop
    ? Math.round(activeSpot.dialogH - dockCardTop + GAP)
    : 0
  // Latch the bottom scroll reserve per (step, target, dialog size) so scrolling the lower
  // rows above the docked coach card — or scrolling the spotlight transiently off-screen —
  // never drops paddingBottom back to 0 mid-scroll and bounces scrollTop.
  const lastDialogSizeRef = useRef('')
  if (!active || !pageMounted) {
    lastDialogSizeRef.current = ''
  } else if (activeSpot) {
    lastDialogSizeRef.current = `${activeSpot.dialogW}x${activeSpot.dialogH}`
  }
  const reserveKey = active && pageMounted && lastDialogSizeRef.current
    ? `${tourKey}:${index}:${resolvedStep?.step?.target ?? step?.target ?? ''}:${lastDialogSizeRef.current}`
    : ''
  const reserveLatchRef = useRef({ key: '', value: 0 })
  if (reserveLatchRef.current.key !== reserveKey) {
    reserveLatchRef.current = { key: reserveKey, value: rawBottomReserve }
  } else if (rawBottomReserve > reserveLatchRef.current.value) {
    reserveLatchRef.current = { key: reserveKey, value: rawBottomReserve }
  }
  const bottomReserve = reserveLatchRef.current.value

  // When a bottom-docked coach card (mobile or short desktop fallback) overlaps a tall
  // spotlight inside `.bt-settings-scroll`, reserve bottom scroll padding so lower rows can
  // scroll cleanly above the card and Tab focus-reveal respects the unobstructed height.
  // Cache the original baseline padding per scroll container so repeated resizes or step
  // transitions never compound paddingBottom or thrash layout.
  const reserveStyleRef = useRef(null)
  useLayoutEffect(() => {
    const restoreReserve = () => {
      const saved = reserveStyleRef.current
      if (!saved) return
      saved.el.style.paddingBottom = saved.prevPad
      saved.el.style.scrollPaddingBottom = saved.prevScrollPad
      reserveStyleRef.current = null
    }
    if (!active || !pageMounted || bottomReserve <= 0) {
      restoreReserve()
      return undefined
    }
    const dialogEl = dialogRef?.current ?? layerRef.current?.closest?.('.bt-settings')
    const targetEl = dialogEl ? resolveStep(dialogEl, step).targetEl : null
    const scrollBox = typeof targetEl?.closest === 'function' ? targetEl.closest('.bt-settings-scroll') : null
    if (!scrollBox?.style) {
      restoreReserve()
      return undefined
    }
    if (reserveStyleRef.current && reserveStyleRef.current.el !== scrollBox) {
      restoreReserve()
    }
    if (!reserveStyleRef.current) {
      const prevPad = scrollBox.style.paddingBottom
      const prevScrollPad = scrollBox.style.scrollPaddingBottom
      const basePad = parseFloat(scrollBox.ownerDocument?.defaultView?.getComputedStyle?.(scrollBox)?.paddingBottom ?? '0') || 0
      reserveStyleRef.current = { el: scrollBox, prevPad, prevScrollPad, basePad }
    }
    const { basePad } = reserveStyleRef.current
    const scrollPad = scrollBox.clientHeight > 48 ? Math.min(bottomReserve, scrollBox.clientHeight - 48) : bottomReserve
    scrollBox.style.paddingBottom = `${Math.round(basePad + bottomReserve)}px`
    scrollBox.style.scrollPaddingBottom = `${Math.round(scrollPad)}px`
    return undefined
  }, [active, pageMounted, bottomReserve, step, resolvedStep?.step?.target, resolvedStep?.targetEl, dialogRef])

  useLayoutEffect(() => () => {
    const saved = reserveStyleRef.current
    if (!saved) return
    saved.el.style.paddingBottom = saved.prevPad
    saved.el.style.scrollPaddingBottom = saved.prevScrollPad
    reserveStyleRef.current = null
  }, [])

  if (!active || !step) return null

  const shownStep = resolvedStep?.key === stepKey ? resolvedStep.step : step
  const narrowViewport = typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth <= 640
  const fallbackStyle = narrowViewport ? { left: 12, right: 12, bottom: 12, width: 'auto' } : { right: 20, bottom: 20 }
  const cardStyle = layout?.style ?? fallbackStyle
  const caretSide = layout && layout.side !== 'dock' && layout.caretPos !== null ? layout.side : null
  const backdropStyle = activeSpot ? {
    clipPath: `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${activeSpot.left}px ${activeSpot.top}px, ${activeSpot.left}px ${activeSpot.top + activeSpot.height}px, ${activeSpot.left + activeSpot.width}px ${activeSpot.top + activeSpot.height}px, ${activeSpot.left + activeSpot.width}px ${activeSpot.top}px, ${activeSpot.left}px ${activeSpot.top}px, 0 0)`,
  } : undefined

  const BadgeIcon = TOUR_ICONS[shownStep.icon] ?? CompassIcon
  const points = Array.isArray(shownStep.points) ? shownStep.points : []
  const examples = Array.isArray(shownStep.examples) ? shownStep.examples : []

  return h(Dialog, {
    variant: 'coach',
    local: true,
    ariaModal: false,
    dismiss: 'none',
    escapePriority: ESCAPE_PRIORITY.TOUR,
    dialogRef: layerRef,
    label: t(shownStep.title),
    onClose: dismiss,
    className: 'bt-tour-layer',
    dataAttrs: { 'data-tour-mode': tour.mode, 'data-tour-step': shownStep.target },
  },
  h('div', {
    className: activeSpot ? 'bt-tour-backdrop' : 'bt-tour-backdrop bt-tour-backdrop-dim',
    style: backdropStyle,
    onMouseDown: event => event.stopPropagation(),
  }),
  activeSpot ? h('div', {
    className: 'bt-tour-spot',
    'data-shape': activeSpot.shape || undefined,
    'aria-hidden': true,
    style: { left: activeSpot.left, top: activeSpot.top, width: activeSpot.width, height: activeSpot.height },
  }) : null,
  h('div', {
    ref: cardRef,
    tabIndex: -1,
    className: 'bt-tour-card',
    'data-side': caretSide || undefined,
    style: cardStyle,
    onMouseDown: event => event.stopPropagation(),
  },
  caretSide ? h('span', {
    className: 'bt-tour-caret',
    'data-side': caretSide,
    'aria-hidden': true,
    style: caretSide === 'top' || caretSide === 'bottom'
      ? { left: `${layout.caretPos}px` }
      : { top: `${layout.caretPos}px` },
  }) : null,
  h('div', { className: 'bt-tour-meta' },
    h('span', { className: 'bt-tour-kicker' },
      h(BadgeIcon),
      h('span', null, t(shownStep.badge ?? 'Guide'))),
    h('div', { className: 'bt-tour-head-end' },
      steps.length > 1 ? h('span', { className: 'bt-tour-count' }, `${index + 1} / ${steps.length}`) : null,
      h('button', { type: 'button', className: 'bt-tour-close', 'aria-label': t('Close'), title: t('Close'), onClick: dismiss }, h(CloseIcon)))),
  h('div', { key: stepKey, ref: bodyRef, className: 'bt-tour-body' },
    h('div', { className: 'bt-tour-title' }, t(shownStep.title)),
    h('p', { className: 'bt-tour-cue' }, t(shownStep.cue)),
    points.length > 0 ? h('ul', { className: 'bt-tour-points' },
      points.map((point, i) => h('li', { key: i }, h('span', { className: 'bt-tour-bullet', 'aria-hidden': true }), h('span', null, t(point))))) : null,
    examples.length > 0 ? h('div', { className: 'bt-tour-examples', 'aria-label': t('Try typing') },
      examples.map((sample, i) => h('span', { key: i, className: 'bt-tour-example' }, `“${t(sample)}”`))) : null,
    shownStep.tip ? h('p', { className: 'bt-tour-tip' }, renderTip(shownStep.tip)) : null),
  steps.length > 1 ? h('div', {
    className: 'bt-tour-steps',
    role: 'group',
    'aria-label': t('Guide steps'),
    onKeyDown: (event) => {
      if (event.defaultPrevented || isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return
      let nextIdx = -1
      if (event.key === 'ArrowRight') nextIdx = Math.min(steps.length - 1, index + 1)
      else if (event.key === 'ArrowLeft') nextIdx = Math.max(0, index - 1)
      else if (event.key === 'Home') nextIdx = 0
      else if (event.key === 'End') nextIdx = steps.length - 1
      if (nextIdx < 0) return
      event.preventDefault()
      event.stopPropagation()
      if (nextIdx !== index) goTo(nextIdx)
      dotRefs.current[nextIdx]?.focus?.({ preventScroll: true })
    },
  },
    steps.map((item, i) => {
      const dotTitle = i === index ? shownStep.title : item.title
      return h('button', {
        key: `${item.page ?? tour.mode}:${item.target}:${i}`,
        ref: (el) => { dotRefs.current[i] = el },
        type: 'button',
        tabIndex: i === index ? 0 : -1,
        className: 'bt-tour-dot',
        'data-state': i === index ? 'active' : i < index ? 'done' : 'todo',
        'aria-current': i === index ? 'step' : undefined,
        'aria-label': t('Step {current} of {total}: {title}', { current: i + 1, total: steps.length, title: t(dotTitle) }),
        title: t(dotTitle),
        onClick: () => goTo(i),
      }, h('span', { className: 'bt-tour-dot-pill', 'aria-hidden': true }))
    })) : null,
  h('div', { className: 'bt-tour-foot' },
    h('button', { type: 'button', className: 'bt-tour-skip', onClick: dismiss }, t('Skip')),
    h('div', { className: 'bt-tour-nav' },
      index > 0 ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: prev }, t('Back')) : null,
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: next }, isLast ? t('Done') : t('Next'))))))
}

export const SETTINGS_TOUR_CSS = `
.bt-tour-card{position:absolute;width:416px;max-width:calc(100% - 24px);max-height:calc(100% - 24px);padding:13px 16px 11px;border-radius:16px;border:.5px solid var(--bt-glass-rim);background:var(--bt-tour-card-bg);box-shadow:var(--bt-tour-card-shadow);color:var(--bt-ink);pointer-events:auto;box-sizing:border-box;display:flex;flex-direction:column;gap:7px;outline:none;transition:${spring(SPRING_SLIDE, 'left')},${spring(SPRING_SLIDE, 'top')};animation:bt-q-in ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing},bt-veil-in .18s ease-out}
.bt-tour-caret{position:absolute;width:10px;height:10px;background:var(--bt-tour-card-bg);pointer-events:none;box-sizing:border-box}
.bt-tour-caret[data-side=top]{top:-5px;translate:-50% 0;rotate:45deg;border-top:.5px solid var(--bt-glass-rim);border-left:.5px solid var(--bt-glass-rim)}
.bt-tour-caret[data-side=bottom]{bottom:-5px;translate:-50% 0;rotate:45deg;border-right:.5px solid var(--bt-glass-rim);border-bottom:.5px solid var(--bt-glass-rim)}
.bt-tour-caret[data-side=left]{left:-5px;translate:0 -50%;rotate:45deg;border-left:.5px solid var(--bt-glass-rim);border-bottom:.5px solid var(--bt-glass-rim)}
.bt-tour-caret[data-side=right]{right:-5px;translate:0 -50%;rotate:45deg;border-top:.5px solid var(--bt-glass-rim);border-right:.5px solid var(--bt-glass-rim)}
.bt-tour-meta{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:26px}
.bt-tour-kicker{display:inline-flex;align-items:center;gap:5px;min-width:0;height:22px;padding:0 9px 0 7px;border-radius:999px;background:var(--bt-accent-soft);color:var(--bt-accent);font-size:11px;line-height:16px;font-weight:500}
.bt-tour-kicker svg{width:13px;height:13px;flex:none}
.bt-tour-kicker>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-tour-head-end{flex:none;display:flex;align-items:center;gap:4px}
.bt-tour-count{flex:none;font-size:11px;line-height:16px;font-weight:500;font-variant-numeric:tabular-nums;padding:2px 8px;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-tour-close{width:28px;height:28px;margin-right:-4px;border:0;border-radius:50%;corner-shape:round;background:none;color:var(--bt-ink-3);display:inline-flex;align-items:center;justify-content:center;padding:0;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-tour-close:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-tour-close:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-tour-close svg{width:14px;height:14px}
.bt-tour-body{display:flex;flex-direction:column;gap:6px;min-height:0;overflow-y:auto;scrollbar-width:thin;animation:bt-tour-step-in .16s ease-out}
.bt-tour-body[data-fade=top]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 14px);mask-image:linear-gradient(to bottom,transparent,#000 14px)}
.bt-tour-body[data-fade=bottom]{-webkit-mask-image:linear-gradient(to top,transparent,#000 14px);mask-image:linear-gradient(to top,transparent,#000 14px)}
.bt-tour-body[data-fade=both]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 14px,#000 calc(100% - 14px),transparent);mask-image:linear-gradient(to bottom,transparent,#000 14px,#000 calc(100% - 14px),transparent)}
@keyframes bt-tour-step-in{from{opacity:0;translate:0 4px}to{opacity:1;translate:0 0}}
.bt-tour-title{font-size:15px;line-height:20px;font-weight:600;color:var(--bt-ink);letter-spacing:-.01em}
.bt-tour-cue{margin:0;font-size:13px;line-height:19px;color:var(--bt-ink-2);text-wrap:pretty}
.bt-tour-points{margin:0;padding:8px 11px;list-style:none;display:flex;flex-direction:column;gap:5px;border-radius:10px;background:var(--bt-hover);border:.5px solid var(--bt-line)}
.bt-tour-points li{display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:17px;color:var(--bt-ink);text-wrap:pretty}
.bt-tour-bullet{flex:none;width:5px;height:5px;margin-top:6px;border-radius:50%;background:var(--bt-accent);opacity:.82}
.bt-tour-examples{display:flex;flex-wrap:wrap;gap:6px}
.bt-tour-example{display:inline-flex;align-items:center;padding:3px 8px;border-radius:6px;border:.5px solid var(--bt-line-2);background:var(--bt-main);color:var(--bt-ink-2);font-size:11px;line-height:16px}
.bt-tour-tip{margin:0;font-size:11px;line-height:16px;color:var(--bt-ink-3);text-wrap:pretty}
.bt-tour-kbd{display:inline-flex;align-items:center;margin:0 2px;padding:0 5px;border-radius:4px;border:.5px solid var(--bt-line-2);background:var(--bt-hover);color:var(--bt-ink-2);font:500 11px/16px var(--bt-mono)}
.bt-tour-steps{flex:none;display:flex;align-items:center;gap:2px;margin:-4px 0 -4px -4px}
.bt-tour-dot{height:28px;min-width:14px;padding:0 3px;border:0;border-radius:8px;background:none;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
.bt-tour-dot:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-tour-dot-pill{display:block;height:5px;width:6px;border-radius:999px;background:var(--bt-line-2);transition:${spring(SPRING_SLIDE, 'width')},background-color .16s ease}
.bt-tour-dot:hover .bt-tour-dot-pill{background:var(--bt-ink-3)}
.bt-tour-dot[data-state=done] .bt-tour-dot-pill{background:color-mix(in srgb,var(--bt-accent) 42%,transparent)}
.bt-tour-dot[data-state=active] .bt-tour-dot-pill{width:20px;background:var(--bt-accent)}
.bt-tour-foot{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:8px;border-top:.5px solid var(--bt-line)}
.bt-tour-skip{height:28px;border:0;background:none;padding:0 8px;margin-left:-8px;border-radius:8px;color:var(--bt-ink-3);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-tour-skip:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-tour-skip:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-tour-nav{display:flex;align-items:center;gap:6px}
.bt-tour-nav .bt-soft-sm{height:28px;padding:0 13px;font-size:12px;font-weight:500;transition:background-color .12s ease,color .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-tour-nav .bt-send{height:28px;padding:0 14px;font-size:12px;font-weight:500}
@media (max-width:640px){.bt-tour-card{width:auto;max-width:calc(100% - 24px);padding:14px 16px 12px}.bt-tour-caret{display:none}}
@media (prefers-reduced-motion:reduce){.bt-tour-card,.bt-tour-body,.bt-tour-dot-pill{animation:none;transition:none}}
body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-tour-card,body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-tour-body,body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-tour-dot-pill{animation:none;transition:none}
`
