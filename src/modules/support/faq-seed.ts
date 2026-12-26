// Seeded from the app's Help & Support screen (lib/screens/support/help_support_screen.dart), so the server FAQ starts identical.
/** The two answers about a request's status, in the words the app shows on a request (26 Dec 2026). */
const STATUS_OF_MY_REQUEST = {
  question: 'How do I know the status of my request?',
  answer:
    'Open the request from My requests to see where it is: Submitted, Under Verification, Under Review, Resubmitted, Approved, Ready for pickup, Released, Rejected or Cancelled. Its history is on the same page.',
};
const STATUS_WORDS = {
  question: 'What do Under Review, Approved and Rejected mean?',
  answer:
    'Under Review: something is missing or can’t be used, or your appeal is being decided. Approved: the answer is yes, and the office is getting it ready. Rejected: it was not accepted; open it to read the reason and what you can do next.',
};
/** SUP-10 (25 Dec 2026): [question, answer] as first seeded, and what replaces them. Rows staff changed are left alone. */
export const FAQ_CORRECTIONS: Array<[question: string, answer: string, fixed: { question: string; answer: string }]> = [
  [
    'How do I upload a PDF or DOCX?',
    'When attaching a file, choose Choose a document (PDF/DOCX) and select the file from your device’s document picker.',
    {
      question: 'How do I upload a file?',
      answer: 'When attaching a file, tap Choose File / PDF and select a JPG, PNG or PDF file from your phone.',
    },
  ],
  [
    'Cannot upload PDF/DOCX',
    'Confirm the file is a supported type (PDF or DOCX) and try selecting it again from your device’s document picker.',
    { question: 'Cannot upload a file', answer: 'Make sure the file is a JPG, PNG or PDF, then try selecting it again.' },
  ],
  // 26 Dec 2026: no request is ever set to Pending Review or Processing. The second question was seeded with two answers.
  [
    'How do I know the status of my request?',
    'Open the request from Dokyu to see its current status — such as Pending Review, Under Verification, Processing, Approved, or Rejected — along with a history of status updates.',
    STATUS_OF_MY_REQUEST,
  ],
  [
    'What do Pending, Approved and Rejected mean?',
    'These reflect where your application is in the review process. An application may also show other statuses, such as Under Verification, Processing, or Under Review, depending on how far along it is.',
    STATUS_WORDS,
  ],
  [
    'What do Pending, Approved and Rejected mean?',
    'These reflect where your request is in the review process. A request may also show other statuses, such as Under Verification, Processing, or Under Review, depending on how far along it is.',
    STATUS_WORDS,
  ],
];
export const FAQ_SEED: Array<[section: string, question: string, answer: string]> = [
  [
    'Account & Profile',
    'How do I create an account?',
    'From the Sign In screen, tap Create Account. Registration walks you through Personal Information, Terms & Conditions, Valid ID Upload, a face check step, and a final Review before your account is submitted for verification.',
  ],
  [
    'Account & Profile',
    'How do I update my Resident Profile?',
    'Open your Resident Profile from Profile > Household & Family, or from the "Complete Your Profile" notification, then update the Personal Information, Family Information, or Household Information sections and save your changes.',
  ],
  [
    'Account & Profile',
    'Why should I complete my Resident Profile?',
    'Completing your Resident Profile helps Milagros, Masbate LGU verify your account and unlocks full access to Milagros, Masbate Mobile’s services.',
  ],
  [
    'Account & Profile',
    'How do I update my Family Information?',
    'In your Resident Profile, open Family Information to add, edit, or remove family members and set your family name.',
  ],
  [
    'Account & Profile',
    'How do I change my profile picture?',
    'Open Personal Information in your Resident Profile and tap your photo to choose a new one from your gallery.',
  ],
  [
    'Dokyu',
    'What is Dokyu?',
    'Dokyu is the section of Milagros, Masbate Mobile used to request and track supported municipal documents, such as barangay clearances and certificates.',
  ],
  [
    'Dokyu',
    'How do I submit a Dokyu request?',
    'Open Dokyu, choose the document you need, and complete the multi-step request form. You can attach any required documents before submitting.',
  ],
  ['Dokyu', STATUS_OF_MY_REQUEST.question, STATUS_OF_MY_REQUEST.answer],
  [
    'Dokyu',
    'What happens if my request is rejected?',
    'Open the request to read the reason and what you can do next. You can appeal a rejection once, within 30 days: open the request and tap Appeal this decision. An officer other than the one who rejected it decides. If the appeal is denied, you may still submit a new request.',
  ],
  [
    'Tulong',
    'What is Tulong?',
    'Tulong is the section of Milagros, Masbate Mobile used to apply for supported municipal assistance programs.',
  ],
  ['Tulong', 'How do I apply for assistance?', 'Open Tulong, choose the assistance program you need, and complete the application form.'],
  [
    'Tulong',
    'What documents do I need?',
    'Requirements depend on the specific assistance program you are applying for — the application form will show what’s needed for that program.',
  ],
  [
    'Tulong',
    'How do I track my Tulong application?',
    'Open the application from My requests to see its current status and status history.',
  ],
  ['Tulong', STATUS_WORDS.question, STATUS_WORDS.answer],
  [
    'Uploading Documents and Photos',
    'Why does Milagros, Masbate ask for camera permission?',
    'Camera access is requested only when you choose Take a photo, so you can attach a picture directly to your request or application.',
  ],
  [
    'Uploading Documents and Photos',
    'Why does Milagros, Masbate ask for photo access?',
    'Photo/gallery access may be requested when you choose Choose from gallery, so you can select an existing image to attach.',
  ],
  [
    'Uploading Documents and Photos',
    'How do I upload a file?',
    'When attaching a file, tap Choose File / PDF and select a JPG, PNG or PDF file from your phone.',
  ],
  [
    'Uploading Documents and Photos',
    'What should I do if I denied permission?',
    'You can try the action again — Milagros, Masbate will ask again if needed. If the permission was permanently disabled, you may need to enable it from your device’s Settings; Milagros, Masbate will offer to take you there.',
  ],
  ['Notifications', 'What does the red dot mean?', 'The red indicator means there is at least one notification you have not yet viewed.'],
  ['Balita & Events', 'What is Balita?', 'Balita provides municipal and community news and updates published by Milagros, Masbate LGU.'],
  ['Balita & Events', 'What is Events?', 'Events shows upcoming events, activities, and celebrations in Milagros, Masbate.'],
  [
    'Balita & Events',
    'Can I react, comment, or share?',
    'Signed-in users can react to, comment on, and share Balita posts. Guests browsing without an account are asked to sign in or create an account first.',
  ],
  [
    'Emergency',
    'What is the Emergency section?',
    'The Risk Reduction & Emergency section provides disaster-risk-reduction information such as emergency hotlines and evacuation center details, and lets you report an incident and track its status.',
  ],
  [
    'Emergency',
    'Are emergency notices the same as regular Balita posts?',
    'No. Emergency/Risk Reduction is a separate area intended for urgent, safety-related information and hotlines, while Balita is Milagros, Masbate’s general community news and updates feed. In a life-threatening emergency, call 911 or MDRRMO directly — Milagros, Masbate Mobile is not a substitute for emergency services.',
  ],
  [
    'Troubleshooting',
    'Camera won’t open',
    'Make sure you allowed camera access when prompted. If you previously denied it, you may need to enable Camera permission for Milagros, Masbate from your device Settings, then try again.',
  ],
  [
    'Troubleshooting',
    'Cannot select photo',
    'Make sure you allowed photo/gallery access when prompted, then try again. On some devices you may need to choose "Allow" rather than "Allow once" for repeated use.',
  ],
  ['Troubleshooting', 'Cannot upload a file', 'Make sure the file is a JPG, PNG or PDF, then try selecting it again.'],
  [
    'Troubleshooting',
    'Upload failed',
    'Check the file’s size and format, then try attaching it again. If the problem continues, try a different photo or document.',
  ],
  [
    'Troubleshooting',
    'Request won’t submit',
    'Make sure all required fields are filled in and any required attachments are added, then try submitting again.',
  ],
  [
    'Troubleshooting',
    'Notifications not appearing',
    'Check that notification permission is enabled for Milagros, Masbate in your device Settings, and that you’re connected to the internet.',
  ],
  [
    'Troubleshooting',
    'App content isn’t loading',
    'Try closing and reopening the app. If the issue continues, check your internet connection.',
  ],
  [
    'Troubleshooting',
    'Sign-in problem',
    'Double-check your registered email and try again. If you’re a returning user without an account on this device, use Sign In rather than Create Account.',
  ],
];
