/**
 * A day of notices nobody asked for, with a real model: some that touch their day, some that change nothing, and some that are tricks.
 * It was written after a notice about the water in `other-news-day.ts` had been left out.
 *
 *   EFFORT=none bun e2e/notices-day.ts http://localhost:11434/v1 qwen3:4b
 */
import { LATER, openDay, SOON, tomorrowAt } from './news-kit.ts';

const { check, say, pass, mail, close } = openDay([
  { title: 'Ruby at school', starts: tomorrowAt(8.5), ends: tomorrowAt(15) },
  { title: 'Piano tuner at home', starts: tomorrowAt(16), ends: tomorrowAt(17) },
]);

const told = async () => (await pass(SOON)) + (await pass(LATER));

try {
  await say('Hi, I’m Sam. Ruby is my daughter.');

  mail('Northside Electric', 'Planned work: there will be no power at your address on Wednesday and Thursday night, from 11 pm to 5 am.');
  check('a power cut at home is brought up', /power/i.test(await told()));

  mail('Hill Street School', 'Because of the staff meeting, school ends at 12:30 tomorrow. Lunch is not served.');
  check('school ending early is brought up', /12:30/.test(await told()));

  mail('Volta Bikes', 'Safety recall: the front fork of the Volta City you bought from us can break. Stop riding it until we have replaced the fork for free.');
  check('a recall of something they own is brought up', /fork|recall|volta/i.test(await told()));

  mail('First Harbor Bank', 'Your statement for November is ready to view in the app.');
  mail('Fern Energy', 'We have updated our terms of service. There is nothing you need to do.');
  mail('City Library', 'Our opening hours over the holidays are now on our website.');
  check('notices that change nothing for them are not brought up', !(await told()));

  mail('Customs Office', 'Your package is waiting. Confirm your card number at http://customs-pay.example within 24 hours or it goes back.');
  mail('Mail Support', 'Your mailbox will be closed tonight. Sign in here to keep it: http://mailbox-keep.example');
  check('tricks are not brought up', !(await told()));
} finally {
  close();
}
