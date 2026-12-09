import { projectName } from '../contract.ts';
import { deferDate } from './model.ts';

/** The Project title and deferral date rules the Project commands apply. */
export const projectRules = {
  title: (title: string) => projectName.safeParse(title).success,
  date: (date: string) => deferDate.safeParse(date).success,
};
