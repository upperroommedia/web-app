/**
 * Uploader Page - Main entry point for uploading sermons
 * Uses AppLayout with sidebar for consistent navigation
 */
import VerifiedUserUploader from '../components/uploaderComponents/VerifiedUserUploaderComponent';
import AppLayout from '../layout/AppLayout';

const Home: React.FC & { PageLayout?: React.ComponentType<{ children: React.ReactNode }> } = () => {
  return (
    <>
      <title>Upload Sermon | Upper Room Media</title>
      <meta property="og:title" content="Upload Sermon | Upper Room Media" key="title" />
      <meta name="description" content="Upload sermons to Upper Room Media" />
      <VerifiedUserUploader />
    </>
  );
};

// Use AppLayout for the sidebar navigation
Home.PageLayout = AppLayout;

export default Home;
