# Lumirror Evaluation

Lumirror manages anonymous employee evaluation activities, their participants, assigned targets, and submitted scores.

## Language

**Review Period**:
A named time window used to group evaluation activities.
_Avoid_: Cycle, season

**Evaluation Activity**:
A scheduled evaluation with one rule set, a participant set, and either a target employee set or a target team set.
_Avoid_: Evaluation code, campaign

**Participant**:
An employee selected to evaluate targets in an evaluation activity.
_Avoid_: Reviewer, user

**Member Tag**:
A reusable descriptive label assigned to one or more employees. A member tag never grants, revokes, or implies an account permission.
_Avoid_: Role, permission

**Evaluation Target**:
An employee or team selected to receive evaluations in one evaluation activity. Every activity uses exactly one target type.
_Avoid_: Reviewee, subject

**Target Employee**:
An employee used as an evaluation target in a member-target activity.
_Avoid_: Reviewee

**Employee Target Scope**:
The rule that selects target employees for a member-target activity: one team, one department's active teams, or an explicit member list. It is independent from the participant team.
_Avoid_: Department evaluation

**Target Team**:
A team used as an evaluation target in a team-target activity. Its result represents the team as a whole, not an average calculated from its members' separate results.
_Avoid_: Team member set

**Verification Code**:
A single participant's credential for entering an evaluation activity and completing assigned tasks.
_Avoid_: Invitation code, password

**Evaluation Task**:
One participant's assignment to evaluate one evaluation target in one evaluation activity.
_Avoid_: Review, score

**Score Submission**:
The anonymous dimension values and computed total recorded for one completed evaluation task.
_Avoid_: Result, rating

**Score Dimension**:
A configurable measure collected for every target in one evaluation activity.
_Avoid_: Field, metric

**Contribution Direction**:
Whether a score dimension adds to or subtracts from the weighted total.
_Avoid_: Calculation type, positive/negative score

**Timed Invite**:
A single-use entry link whose configured lifetime (five minutes by default) starts only after an explicit browser-bound claim; merely opening the page does not consume it. Claim recovery in the original tab never extends its deadline.
_Avoid_: Temporary code, expiring activity

**Timed Invite Progress**:
The completed, total, and remaining evaluation tasks associated with one timed invite.
_Avoid_: Link usage count

**Evaluation Archive**:
A read-only administrative state for an ended evaluation activity. Archiving hides an activity from the main list without deleting its rules, tasks, invites, scores, or audit history.
_Avoid_: Deletion, end status

**Score Trend Point**:
A frozen published average for one evaluation target in one activity after the minimum sample threshold is met. Incompatible rule signatures must not form a continuous comparable series. Team trend points use only team-target activities and never average employee-target scores.
_Avoid_: Team average

**Scoring Version**:
The arithmetic contract bound into an activity's rule signature. New activities use integer weighted numerators before rounding. Historical activities without an explicit version keep their original floating-point arithmetic and signature; their scores are never silently recalculated.


**Result Publication**:
A manually approved immutable aggregate snapshot after an activity ends or is terminated. Ordinary result APIs, dashboard averages, trends and statistical export consume only visible publications. Withdrawal hides the original snapshot; re-publication does not recalculate it.

**Minimum Sample Size**:
A fixed per-activity threshold of at least three distinct evaluation qualifications per target. Repeated named qualifications are deduplicated; anonymous qualifications cannot prove distinct natural people.

**Invitation Access State**:
Enabled, locked or disabled, independent from unused/in-progress/completed task progress. Synchronizing tasks must never unlock an invitation.

**Historical Access Grant**:
An explicit, audited read grant for one activity and account. It does not transfer activity ownership or permit task, invitation or publication management.

**Business Backup / Disaster Recovery**:
Web business backups retain current accounts on import. SQLite disaster backups restore database state and require separately preserved keys/configuration. Both restore paths revoke sessions and active timed links.
