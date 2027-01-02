import { FunctionComponent } from 'react';
import AvatarWithDefaultImage from './AvatarWithDefaultImage';
import SermonPublishPanel from './SermonPublishPanel';
import Dialog from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import Typography from '@mui/material/Typography';
import CloseIcon from '@mui/icons-material/Close';
import { Sermon } from '../types/SermonTypes';

interface ManagePublishingPopupProps {
  sermon: Sermon;
  open: boolean;
  onClose: () => void;
  onUpdate?: () => void;
}

const ManagePublishingPopup: FunctionComponent<ManagePublishingPopupProps> = ({ sermon, open, onClose, onUpdate }) => {
  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth PaperProps={{ sx: { borderRadius: 2 } }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', pr: 1, pt: 1 }}>
        {/* On phones the sermon title gets the full row, so large text can wrap and stay readable. */}
        <DialogTitle
          sx={{
            flex: 1,
            minWidth: 0,
            display: 'grid',
            gridTemplateColumns: '48px minmax(0, 1fr)',
            alignItems: 'center',
            columnGap: 2,
            pt: 1,
            pb: 1,
            pr: 1,
          }}
        >
          <Box aria-hidden sx={{ gridRow: { sm: 'span 2' } }}>
            <AvatarWithDefaultImage
              altName={sermon.title}
              image={sermon.images?.find((image) => image.type === 'square')}
              width={48}
              height={48}
              borderRadius={8}
            />
          </Box>
          <Typography component="span" variant="h6" fontWeight={600}>
            Publish Sermon
          </Typography>
          <Typography
            component="span"
            variant="body2"
            color="text.secondary"
            sx={{
              gridColumn: { xs: '1 / -1', sm: 2 },
              overflow: 'hidden',
              overflowWrap: 'anywhere',
              display: '-webkit-box',
              WebkitBoxOrient: 'vertical',
              WebkitLineClamp: 5,
            }}
          >
            {sermon.title}
          </Typography>
        </DialogTitle>
        <IconButton aria-label="Close" onClick={onClose} sx={{ flexShrink: 0, width: 44, height: 44 }}>
          <CloseIcon />
        </IconButton>
      </Box>

      <Divider />

      <DialogContent sx={{ p: 3 }}>
        <SermonPublishPanel sermon={sermon} onUpdate={onUpdate} initialAdvancedOpen={false} />
      </DialogContent>
    </Dialog>
  );
};

export default ManagePublishingPopup;
