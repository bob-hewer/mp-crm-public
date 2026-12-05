import resourceTimeGrid from '@fullcalendar/vue3-scheduler/resource-timegrid';
import resourceTimeline from '@fullcalendar/vue3-scheduler/resource-timeline';

// MP CRM is distributed under AGPLv3, including the frontend and backend.
export const resourceCalendarPremium = {
  schedulerLicenseKey: 'AGPL-My-Frontend-And-Backend-Are-Open-Source',
  plugins: [resourceTimeGrid, resourceTimeline],
};
