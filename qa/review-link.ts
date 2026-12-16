import { join } from 'node:path'
import type { Reporter } from '@playwright/test/reporter'

/** Prints where the review page is, pass or fail, so an agent can link it. */
export default class ReviewLink implements Reporter {
  printsToStdio() { return false }
  async onExit() { console.log(`\nReview page: ${join(process.env.BATON_QA_RUN!, 'report', 'index.html')}`) }
}
