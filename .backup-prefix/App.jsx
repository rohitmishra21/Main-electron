import React, { useState, useEffect, useRef } from 'react';
import { fetchGeminiTextResponse, fetchGeminiAudioResponse } from './services/geminiService';

function App() {
  // 1. Persisted State
  const [apiKey, setApiKey] = useState(() => localStorage.getItem('interview_apikey') || '');
  const [resume, setResume] = useState(() => localStorage.getItem('interview_resume') || '');
  
  // 2. UI State
  const [isCompact, setIsCompact] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [history, setHistory] = useState([]);
  
  // 3. App State
  const [isListening, setIsListening] = useState(false);
  const [isClipboardActive, setIsClipboardActive] = useState(false);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [manualInput, setManualInput] = useState('');

  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const lastClipboardTextRef = useRef('');
  const clipboardIntervalRef = useRef(null);

  // Persist settings
  useEffect(() => {
    localStorage.setItem('interview_apikey', apiKey);
    localStorage.setItem('interview_resume', resume);
  }, [apiKey, resume]);

  // IPC Hotkeys Listener (Task 5 prep)
  useEffect(() => {
    if (window.electronAPI && window.electronAPI.onToggleRecording) {
      window.electronAPI.onToggleRecording(() => {
         toggleListen();
      });
    }
  }, [isListening]); // We need to re-bind if isListening changes, or use a ref

  // Setup Clipboard Monitoring
  useEffect(() => {
    if (isClipboardActive) {
      try {
        if (!window.electronAPI) throw new Error("electronAPI not found");
        lastClipboardTextRef.current = window.electronAPI.readClipboard();
        
        clipboardIntervalRef.current = setInterval(() => {
          const text = window.electronAPI.readClipboard();
          if (text && text !== lastClipboardTextRef.current && text.trim().length > 0) {
            lastClipboardTextRef.current = text;
            processTextWithGemini(text);
          }
        }, 1000);
      } catch (e) {
        console.error("Clipboard API failed", e);
        setAnswer("Clipboard monitoring is only supported inside the Electron app. (Make sure you restarted the app)");
        setIsClipboardActive(false);
      }
    } else {
      if (clipboardIntervalRef.current) clearInterval(clipboardIntervalRef.current);
    }
    return () => clearInterval(clipboardIntervalRef.current);
  }, [isClipboardActive, apiKey, resume]);

  // Setup Microphone
  useEffect(() => {
    navigator.mediaDevices.getUserMedia({ audio: true })
      .then(stream => {
        const mediaRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
        mediaRecorderRef.current = mediaRecorder;

        mediaRecorder.ondataavailable = (event) => {
          if (event.data.size > 0) audioChunksRef.current.push(event.data);
        };

        mediaRecorder.onstop = async () => {
          const audioBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
          audioChunksRef.current = []; 
          await processAudioWithGemini(audioBlob);
        };
      })
      .catch(err => {
        console.error('Error accessing microphone:', err);
        setAnswer('Error accessing microphone. Check permissions.');
      });
  }, [apiKey, resume]); // Added deps so onstop captures latest state

  const addToHistory = (q, a) => {
    setHistory(prev => [{ question: q, answer: a, time: new Date().toLocaleTimeString() }, ...prev]);
  };

  const processTextWithGemini = async (textQuestion) => {
    if (!apiKey) return setAnswer("Please enter an API Key first.");
    setIsLoading(true);
    setQuestion(textQuestion);
    setAnswer("Analyzing text...");
    
    try {
      const responseText = await fetchGeminiTextResponse(apiKey, resume, textQuestion);
      setAnswer(responseText);
      addToHistory(textQuestion, responseText);
    } catch (err) {
      setAnswer("API Error: " + err.message);
    } finally {
      setIsLoading(false);
    }
  };

  const processAudioWithGemini = async (audioBlob) => {
    if (!apiKey) return setAnswer("Please enter an API Key first.");
    setIsLoading(true);
    setQuestion("Listening to audio...");
    setAnswer("Analyzing audio...");
    
    try {
      const result = await fetchGeminiAudioResponse(apiKey, resume, audioBlob);
      setQuestion(result.question);
      setAnswer(result.answer);
      addToHistory(result.question, result.answer);
    } catch (err) {
      setQuestion("Error transcribing audio.");
      setAnswer("API Error: " + err.message);
    } finally {
      setIsLoading(false);
    }
  };

  const toggleListen = () => {
    if (!mediaRecorderRef.current) return setAnswer('Microphone not initialized.');
    if (!isListening) {
        audioChunksRef.current = [];
        setQuestion('');
        setAnswer('');
        mediaRecorderRef.current.start();
        setIsListening(true);
    } else {
        mediaRecorderRef.current.stop();
        setIsListening(false);
    }
  };

  const handleManualSubmit = (e) => {
    if (e.key === 'Enter' && manualInput.trim()) {
      processTextWithGemini("USER MID-INTERVIEW INSTRUCTION/QUESTION: " + manualInput);
      setManualInput('');
    }
  };

  return (
    <div className="app-container">
      <div className="header">
        <h2>Interview Copilot</h2>
        <div className="header-actions">
           <button className="icon-btn" onClick={() => setShowHistory(!showHistory)} title="History">
              {showHistory ? '🔙' : '📜'}
           </button>
           <button className="icon-btn" onClick={() => setIsCompact(!isCompact)} title="Toggle Compact Mode">
              {isCompact ? '⬇️' : '⬆️'}
           </button>
           <button className="close-btn" onClick={() => window.close()}>×</button>
        </div>
      </div>
      
      {showHistory ? (
         <div className="history-area content-area">
            <h3>Interview History</h3>
            {history.length === 0 && <p style={{color:'#888'}}>No questions recorded yet.</p>}
            {history.map((item, idx) => (
               <div key={idx} className="history-item">
                  <div className="time-badge">{item.time}</div>
                  <div className="transcript-box" style={{marginBottom:'5px'}}>
                    <h4>🗣️ Question:</h4>
                    <p>{item.question}</p>
                  </div>
                  <div className="answer-box">
                    <h4>💡 Answer:</h4>
                    <p>{item.answer}</p>
                  </div>
               </div>
            ))}
         </div>
      ) : (
         <>
            {!isCompact && (
              <div className="settings">
                <input 
                  type="password" 
                  value={apiKey} 
                  onChange={(e) => setApiKey(e.target.value)} 
                  placeholder="Gemini API Key"
                />
                <textarea
                   value={resume}
                   onChange={(e) => setResume(e.target.value)}
                   placeholder="Optional: Paste your resume or job description here to tailor answers to your experience."
                   rows="2"
                />
              </div>
            )}

            <div className="status-area">
               <button 
                  className={`listen-btn ${isListening ? 'active' : ''}`}
                  onClick={toggleListen}
               >
                  {isListening ? '⏹ Stop Recording' : '🎙 Hold to Record'}
               </button>
               
               <button 
                  className={`clipboard-btn ${isClipboardActive ? 'active' : ''}`}
                  onClick={() => setIsClipboardActive(!isClipboardActive)}
               >
                  {isClipboardActive ? '✅ Monitoring Clipboard' : '📋 Monitor Clipboard'}
               </button>
            </div>

            <div className="settings" style={{marginBottom: '15px'}}>
               <input 
                 type="text" 
                 value={manualInput} 
                 onChange={(e) => setManualInput(e.target.value)} 
                 onKeyDown={handleManualSubmit}
                 placeholder="Type a manual question or correction, then press Enter..."
                 style={{ borderColor: manualInput ? '#ff9800' : 'rgba(255, 255, 255, 0.1)' }}
               />
            </div>

            <div className="content-area">
              {question && (
                  <div className="transcript-box">
                    <h4>🗣️ HR Question:</h4>
                    <p>{question}</p>
                  </div>
              )}
              
              <div className="answer-box">
                <h4>💡 AI Suggestion:</h4>
                {isLoading ? (
                   <div className="loader">Analyzing and generating response...</div>
                ) : (
                   <p>{answer || "Ready! Record audio or copy text."}</p>
                )}
              </div>
            </div>
         </>
      )}
    </div>
  );
}

export default App;
