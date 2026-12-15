const buildSystemPrompt = (resume) => {
  let p = "You are a real-time technical interview copilot. Your job is to provide the exact words the candidate should say to answer the interviewer's question. Keep your spoken answer under 3 sentences. Use VERY SIMPLE English and easy grammar so it is easy to read quickly and natural to speak out loud. If the interviewer asks for code, you MUST provide the code snippet clearly formatted, followed by a brief 1-2 sentence description explaining how it works.";
  
  if (resume) {
     p += `\n\nHere is the candidate's resume and background:\n"""\n${resume}\n"""\nCRITICAL INSTRUCTION: Base your answers strictly on the resume provided above. If the interviewer asks about the candidate's name, experience, tech stack, or projects, you MUST pull the exact facts from this resume.`;
  }
  return p;
};

export const fetchGeminiTextResponse = async (apiKey, resume, textQuestion) => {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: buildSystemPrompt(resume) }] },
      contents: [{ parts: [{ text: "The interviewer asked this question: " + textQuestion }] }]
    })
  });
  
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  
  return data.candidates[0].content.parts[0].text;
};

export const fetchGeminiAudioResponse = async (apiKey, resume, audioBlob) => {
  const base64Audio = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(audioBlob);
  });

  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: buildSystemPrompt(resume) }] },
      generationConfig: {
         responseMimeType: "application/json",
      },
      contents: [{ 
        parts: [
          { text: "Listen to the attached audio of the interviewer speaking. 1) Transcribe exactly what the interviewer asked. 2) Provide a brilliant, conversational answer for the candidate to say out loud based strictly on their resume context. Return a JSON object with exactly two keys: 'question' and 'answer'." },
          { inlineData: { mimeType: "audio/webm", data: base64Audio } }
        ] 
      }]
    })
  });

  const data = await response.json();
  if (data.error) throw new Error(data.error.message);

  const jsonString = data.candidates[0].content.parts[0].text;
  return JSON.parse(jsonString); // Returns { question, answer }
};
