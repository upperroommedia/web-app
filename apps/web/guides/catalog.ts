import { canUserRolePublish, canUserRoleUpload, UserRole, type UserRoleType } from '../types/User';

export type Role = UserRoleType;
export const roleNames: Record<Role, string> = {
  user: 'Awaiting access',
  uploader: 'Uploader',
  publisher: 'Publisher',
  admin: 'Admin',
};

export type Picture =
  | 'access'
  | 'details'
  | 'audio'
  | 'lists'
  | 'automatic'
  | 'received'
  | 'sermons'
  | 'publish'
  | 'people'
  | 'phone';
export interface Step {
  title: string;
  text: string;
  picture: Picture;
  target?: string;
}
export interface Guide {
  id: 'start' | 'upload' | 'publish' | 'changes';
  title: string;
  summary: string;
  steps: Step[];
}
interface Release {
  version: number;
  title: string;
  notes: string[];
  tour: Guide;
}

const details: Step = {
  title: 'Start with the sermon details',
  text: 'Enter a title, date and description. Add the speaker, topic and artwork so people can find the sermon later.',
  picture: 'details',
  target: 'details',
};
const lists: Step = {
  title: 'Check where it belongs',
  text: 'The speaker and topic help select lists. Open Advanced list config to review them. Use Upload to series if this sermon is part of a series.',
  picture: 'lists',
  target: 'lists',
};
const audio: Step = {
  title: 'Add a file or a YouTube link',
  text: 'Drop in an audio file or switch to a YouTube URL. Listen to the selection and trim the start and end before uploading.',
  picture: 'audio',
  target: 'audio',
};
const automatic: Step = {
  title: 'Choose whether to publish',
  text: 'Turn on “Publish automatically” to send finished audio to SoundCloud and the selected Subsplash lists and series. It starts off for every new upload.',
  picture: 'automatic',
  target: 'automatic',
};
const received: Step = {
  title: 'Wait for “Source received”',
  text: 'Keep this tab open while your file transfers. Once you see “Source received”, you can close the page. Audio processing continues in the background.',
  picture: 'received',
  target: 'upload',
};
const library: Step = {
  title: 'Find your sermon again',
  text: 'Open Sermons and search by title. Select the sermon to check its progress, listen to the audio or follow any instructions that need your attention.',
  picture: 'sermons',
  target: 'sermons',
};
const destinations: Step = {
  title: 'Review your destinations',
  text: 'Once the audio is ready, open the sermon and find Publish Sermon. Check the lists, series and SoundCloud. Use Advanced publish config to choose specific destinations.',
  picture: 'lists',
  target: 'destinations',
};
const accepted: Step = {
  title: 'Wait for “Request accepted”',
  text: 'Choose Publish and wait for confirmation. Once the request is accepted, you can leave the page. Publishing will continue even if you close the browser.',
  picture: 'publish',
  target: 'publish',
};
const followUp: Step = {
  title: 'Check the result',
  text: 'Return to the sermon to see which destinations finished. If automatic publishing stops for review, check the audio and destinations before publishing manually.',
  picture: 'received',
  target: 'progress',
};
const people: Step = {
  title: 'Help your team get access',
  text: 'Open Users to review role requests and manage access. Give uploaders permission to prepare sermons and publishers permission to send them to listeners.',
  picture: 'people',
  target: 'people',
};
const homeScreen: Step = {
  title: 'Add the uploader to your Home Screen',
  text: 'On iPhone, open this site in Safari, tap Share and choose Add to Home Screen. On Android, open the Chrome menu and choose Install app or Add to Home screen.',
  picture: 'phone',
};
const viewInApp: Step = {
  title: 'See a sermon in the app',
  text: 'Open a published sermon and tap View in app. On your phone, it opens that sermon in the Upper Room Media app so you can see what listeners see.',
  picture: 'sermons',
};
const access: Guide = {
  id: 'start',
  title: 'Request access',
  summary: 'Choose a role and follow your request.',
  steps: [
    {
      title: 'Choose the role you need',
      text: 'Choose Uploader to prepare sermons. Choose Publisher if you also need to send them to SoundCloud and Subsplash.',
      picture: 'access',
      target: 'role',
    },
    {
      title: 'Tell the team how you’ll help',
      text: 'In Reason, describe what you’ll be working on and who you work with. Select Submit Request when you’re ready.',
      picture: 'details',
      target: 'reason',
    },
    {
      title: 'Check for a decision',
      text: 'Use Refresh next to Open Requests to check your status. After approval, sign in again if your new tools haven’t appeared.',
      picture: 'received',
      target: 'requests',
    },
  ],
};

export function guidesFor(role: Role): Guide[] {
  if (!canUserRoleUpload(role)) return [access];
  const publishing = canUserRolePublish(role);
  const start: Guide = {
    id: 'start',
    title:
      role === 'admin'
        ? 'Get to know your workspace'
        : publishing
        ? 'Your first published sermon'
        : 'Your first sermon',
    summary:
      role === 'admin'
        ? 'From preparing a sermon to helping your team.'
        : publishing
        ? 'Learn when to publish and where to check progress.'
        : 'Get started with audio, details and progress.',
    steps: [
      details,
      audio,
      ...(publishing ? [automatic] : []),
      received,
      library,
      ...(role === 'admin' ? [people] : []),
    ],
  };
  const upload: Guide = {
    id: 'upload',
    title: 'Upload a sermon',
    summary: 'Choose lists, trim the audio and know when you can leave.',
    steps: [details, lists, audio, ...(publishing ? [automatic] : []), received, library],
  };
  const publish: Guide = {
    id: 'publish',
    title: 'Publish a sermon',
    summary: 'Send it automatically or review each destination first.',
    steps: [automatic, destinations, accepted, followUp],
  };
  return publishing ? [start, upload, publish] : [start, upload];
}

// Newest first. Increment version for new announcements and keep older notes readable.
export function releasesFor(role: Role): Release[] {
  if (role === UserRole.USER)
    return [
      {
        version: 1,
        title: 'Track your access request',
        notes: [
          'Open Requests shows your request status. Use Refresh to check for a decision without submitting a second request.',
        ],
        tour: access,
      },
    ];
  const publishing = canUserRolePublish(role);
  const title = publishing ? 'Upload now, publish when ready' : 'Uploads continue in the background';
  const summary = publishing
    ? 'Choose automatic publishing and learn when it’s safe to leave the page.'
    : 'Learn when it’s safe to leave and how to find your sermon again.';
  const phoneTitle = 'Use the uploader like an app';
  return [
    {
      version: 2,
      title: phoneTitle,
      notes: [
        'Save the uploader to your Home Screen to open it full screen, like any other app. On iPhone, open this site in Safari, tap Share and choose Add to Home Screen. On Android, open the Chrome menu and choose Install app or Add to Home screen.',
        'Published sermons now have a View in app button. On your phone, it opens that sermon in the Upper Room Media app.',
      ],
      tour: {
        id: 'changes',
        title: phoneTitle,
        summary: 'Save it to your Home Screen and open published sermons in the app.',
        steps: [homeScreen, viewInApp],
      },
    },
    {
      version: 1,
      title,
      notes: [
        'Upload a file or use a YouTube link. Keep the page open until you see “Source received”. You can then leave while the audio processes.',
        ...(publishing
          ? [
              'Publish automatically is optional for each upload. It sends the processed audio to SoundCloud and the selected Subsplash lists and series.',
              'Prefer to review first? Publish from the sermon page. After “Request accepted”, you can close the page and return to check each destination.',
            ]
          : ['Go to Sermons and open your upload to follow its progress or see if anything needs your attention.']),
      ],
      tour: {
        id: 'changes',
        title,
        summary,
        steps: publishing ? [automatic, received, accepted, followUp] : [audio, received, library],
      },
    },
  ];
}

export function invitationFor(role: Role, seen: number, createdAt?: string, now = Date.now()) {
  const release = releasesFor(role)[0];
  if (seen >= release.version) return undefined;
  const newAccount = createdAt && Date.parse(createdAt) >= now - 7 * 24 * 60 * 60 * 1000;
  const welcome = seen === 0 && (role === 'user' || newAccount);
  return { welcome: Boolean(welcome), guide: welcome ? guidesFor(role)[0] : release.tour, version: release.version };
}
