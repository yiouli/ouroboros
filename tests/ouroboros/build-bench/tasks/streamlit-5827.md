# Don't rerun on widget interaction

When a user interacts with a widget, Streamlit always reruns the entire script. There are ways to get around this (forms, caching, ...) but sometimes it would be really useful to just do something like `st.slider(..., rerun=False)`. 

See requests in this very popular forum post: https://discuss.streamlit.io/t/how-to-prevent-the-reloading-of-the-whole-page-when-i-let-the-user-to-perform-an-action/10800/7

This touches on the fundamental of Streamlit so we'll need to think this through carefully. No guarantees that we'll do this anytime soon! If you have use cases, please post them here (and upvote the issue!) so we can prioritize and see what's the best way to solve all problems. 

---

Community voting on feature requests enables the Streamlit team to understand which features are most important to our users.

**If you'd like the Streamlit team to prioritize this feature request, please use the 👍 (thumbs up emoji) reaction in response to the initial post.**

![Views](https://api.views-badge.org/badge/st-issue-5827)

## Comments

### cmayoracurzio (2022-12-08)

Not 100% sure, but it seems a hypothetical "rerun" argument in widgets might overlap with the behavior of the "key" argument that already exists (which controls when widgets are reset).

### juancamilog (2023-05-04)

An use case where this would be useful is a combination of a selectable dataframe (using streamlit aggrid) and an image gallery. The user would select which rows to display from the aggrid table.

The problem with the current streamlit design is that when the user selects a row in the table, all of the previously rendered images (from previous row selections) will be re-loaded. It's not a porblem when you select 2 or 3 rows, but it becomes a problem when you select more than 10-20 rows.

### timothylimyl (2023-07-19)

current roadblock that led me to this issue was:

- Trying to setup a feedback form for users
- Upon submission of feedback form (either by st.button or st.form..button), the page reloads and clears everything. 
- Tried st.forms, thought it would work but due to the nature of streamlit, it will force a reload of the script upon submission and clear everything

Expectation is:

- Upon submission of feedback form, only the form clears but everything else is remain outputted on the page.  
- If user want to provide another feedback, the user can still look at the app output and submit another feedback.

### NLPBrewer (2023-08-22)

My current issue: https://discuss.streamlit.io/t/st-file-uploader-is-returning-to-login-page-after-file-upload/49717

### yash2mehta (2023-10-31)

Pulled my hair out trying to implement this. Plsss implement this. Love streamlit but this is detering me away

### rtayeb (2023-11-01)

OK. This might be asking too much, but I am going to ask it anyway. In multi page setup I wish there was an option to freeze the pages and when navigating in between the pages you can maintain the data, results and values they are displaying. Most of my applications involve loading a large panda dataframe in a dashboard type page with lots of calculations. I wish I did not have to start fresh loading data and doing calculations all over again. I guess this requires streamlit to save the current state of the page completely and return it to the user when he/she goes back to the original page. This feature makes streamlit behave more like a regular application and, in my opinion, makes it more practical.  OK I said it knowing that it has zero chance to be implemented. Regardless, I am very thankful to streamlit team for their great work. Keep up the good work and have a wonderful night

### rychardbarros (2024-01-09)

It would be a very useful feature, especially when it is necessary to generate just one specific component without the need for a rerun.

### ChrisDelClea (2024-04-12)

+1

### CapricornJay (2024-07-16)

+1

### rohanprasadsap (2024-07-19)

I have a use case where I am starting an execution chain using theis framework called crewai. The application is essentially a chatbot where the main widget I am using is st.chat_input().

Now every time I interact with this widget, it reruns my script which starts the crew execution chain from the beginning which renders the chats messages on top of the pre existing ones which makes it not very efficient. 

1. Of course I used `st.session_state` to control this behavior but I realized that my crew execution chain actually stops ever time the widget is used. iI want my crew execution chain to continue. I have even tried using `st.forms()` for this but with little to no success.

2. I also tried this: I wrapped the the render_chat_input() function with a @st.experimental_fragment as shown below:
```
# Function to render the st.chat_input()
@st.experimental_fragment
def render_chat_message():
        human_input = st.chat_input("Type your message here...", key="user_input", on_submit=handle_chat_input)
```
Now with this fragment rendered. The issue is that any interaction I have with this widget only updates this particular fragment. What I mean specifically by this is that when the session state state is changed in this fragment, it is not visible outside of this fragment. This is preventing my code logic from seeing the updates/changes made to the session state in the chat_input()

I really love streamlit and I want to continue using it. Is there any text input or chat input based widget in streamlit that does not trigger a rerun of the application?

### PingPongSet (2024-12-08)

Hi All,

I wonder if the feature has been implemented? If not, what is the roadmap? what is an alternative?
