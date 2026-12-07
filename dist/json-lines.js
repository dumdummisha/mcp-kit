// The JSON objects in a stream of lines, such as a CLI's `--format json` output. A line that is not a JSON object
// (plain-text noise, or a line cut mid-write) is skipped.
export const parseJsonLines = (text) => text.split('\n').flatMap((line) => parseJsonObject(line.trim()));
// The object a text holds, as a list of one, or an empty list when the text is not a JSON object.
export const parseJsonObject = (text) => {
    if (!text.startsWith('{')) {
        return [];
    }
    try {
        return [JSON.parse(text)];
    }
    catch {
        return [];
    }
};
