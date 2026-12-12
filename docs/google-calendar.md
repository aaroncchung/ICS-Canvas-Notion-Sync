# Google Calendar setup

Live sync can mirror future Canvas assignments from Notion to a dedicated Google calendar. Leave both Google secrets unset to keep it off. No extension changes are needed.

1. Enable the [Google Calendar API](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com) in a Google Cloud project. [Create a service account](https://developers.google.com/workspace/guides/create-credentials#service-account) and generate a JSON key. It needs no project role or domain-wide delegation.
2. In your own Google Calendar, create a private secondary calendar called **Canvas**. Share only this calendar with the service account's `client_email` and grant **Make changes to events**.
3. In your Google Calendar settings, select **Canvas ? Event notifications**. Add notifications **1 day** and **2 hours** before timed events. Google [keeps reminders private to each account](https://developers.google.com/workspace/calendar/api/concepts/reminders). The sync sets both popups for the service account. Your [personal calendar defaults](https://support.google.com/calendar/answer/37242?hl=en) control alerts on your devices.
4. In the **private runner** repository, go to **Settings ? Secrets and variables ? Actions**. Add both repository secrets before the next scheduled sync.

   | Secret                        | Value                                                                                      |
   | ----------------------------- | ------------------------------------------------------------------------------------------ |
   | `GOOGLE_CALENDAR_ID`          | Calendar ID under **Canvas ? Integrate calendar**. Use the ID, never the private iCal URL. |
   | `GOOGLE_SERVICE_ACCOUNT_JSON` | Entire service account JSON key, including the braces. Keep it out of Git, logs and chat.  |

5. Run the runner's **sync** mode and check the Google Calendar counts in the job summary. Check a deadline and its notifications in your own account. Validate and dry-run make no Google requests.

Each event shows the Notion course and assignment title and links to Canvas when a URL exists. The event starts and ends at the override, effective or Canvas deadline, in that order. Dates without a time use 11:59 pm in `NOTION_TIMEZONE`. Only future deadlines are included.

Edit assignments in Notion. On the next successful sync, Done, removed, undated, deleted and past assignments lose their managed events. Reopened future assignments return. A missing feed item alone does not delete an event. Duplicate Notion UIDs are left alone. Only events marked for this assignments database are managed.

A Google error fails the run without undoing successful Notion writes. Fix the reported issue and rerun sync. Removing both secrets stops future calendar writes and leaves existing events in place.
